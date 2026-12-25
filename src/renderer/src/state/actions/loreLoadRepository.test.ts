// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  LoreEventTag,
  LoreRepositoryInstanceVfs,
} from "@lore-vcs/sdk/types/enums";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { detectLocalOnlyFromConfig } from "./loreLoadRepository";
import { setRepositoryVfsType } from "../slices/repositoriesSlice";

import type { LoreEvent } from "@lore-vcs/sdk/types/events";
import type { AwaitLoreInvokeOptions } from "@renderer/utils/awaitLoreInvoke";

const REPO_PATH = "/repo";

const configEvent = (key: string, value: string): LoreEvent =>
  ({
    tag: LoreEventTag.REPOSITORY_CONFIG_GET,
    data: { key, value },
  }) as unknown as LoreEvent;

const awaitLoreInvokeMock = vi.fn();

vi.mock("@renderer/utils/awaitLoreInvoke", () => ({
  awaitLoreInvoke: (options: AwaitLoreInvokeOptions<unknown>) =>
    awaitLoreInvokeMock(options),
  createAbortError: () => {
    const err = new Error("Aborted");
    err.name = "AbortError";
    return err;
  },
  isAbortError: (err: unknown) =>
    err instanceof Error && err.name === "AbortError",
}));

const cancelReadsMock = vi.fn();
vi.mock("@renderer/utils/loreReadCancellation", () => ({
  cancelReads: (...args: unknown[]) => cancelReadsMock(...args),
  isSameRepositoryPath: (a: string, b: string) =>
    a.replace(/[\\/]+$/, "") === b.replace(/[\\/]+$/, ""),
  registerCancellableRead: () => () => {},
}));

const cancelRepositoryScansMock = vi.fn();
vi.mock("@renderer/utils/cancelRepositoryScans", () => ({
  cancelRepositoryScans: (...args: unknown[]) =>
    cancelRepositoryScansMock(...args),
}));

const cancelSupersededStatusReadsMock = vi.fn();
vi.mock("@renderer/utils/cancelSupersededStatusReads", () => ({
  cancelSupersededStatusReads: (...args: unknown[]) =>
    cancelSupersededStatusReadsMock(...args),
}));

const adoptRepositoryScopedStateMock = vi.fn();
vi.mock("../adoptRepositoryScopedState", () => ({
  adoptRepositoryScopedState: (...args: unknown[]) =>
    adoptRepositoryScopedStateMock(...args),
}));

// Route responses by the config key each repositoryConfigGet reads, replaying a
// matching REPOSITORY_CONFIG_GET event (or none) like the real invoke.
const withConfig = (config: { remote_url?: string }) => {
  awaitLoreInvokeMock.mockImplementation(
    (options: AwaitLoreInvokeOptions<unknown>) => {
      const key = (options.args.loreLibArgs as { key: string }).key;
      const value = config[key as keyof typeof config];
      if (value !== undefined) {
        options.onEvent?.(configEvent(key, value));
      }
      return Promise.resolve({ status: 0 });
    }
  );
};

beforeEach(() => {
  awaitLoreInvokeMock.mockReset();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("detectLocalOnlyFromConfig", () => {
  it("treats the rejection for a no-remote failure as local-only", async () => {
    // The real helper rejects a nonzero reply with the reply's errorMessage,
    // which main fills from COMPLETE when no error log was emitted.
    awaitLoreInvokeMock.mockRejectedValue(new Error("No remote configured"));

    expect(await detectLocalOnlyFromConfig(REPO_PATH)).toBe(true);
  });

  it("waits for the config stream to complete before reading remote_url", async () => {
    const completeEvent = {
      tag: LoreEventTag.COMPLETE,
      data: { status: 0 },
    } as unknown as LoreEvent;
    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) => {
        // Without resolveOnComplete the reply settles before any event lands.
        if (!options.resolveOnComplete) return Promise.resolve({ status: 0 });
        return new Promise((resolve) => {
          setTimeout(() => {
            options.onEvent?.(
              configEvent("remote_url", "lores://lore.example.com")
            );
            options.onEvent?.(completeEvent);
            resolve({ status: 0 });
          }, 0);
        });
      }
    );

    expect(await detectLocalOnlyFromConfig(REPO_PATH)).toBe(false);
    expect(awaitLoreInvokeMock).toHaveBeenCalledWith(
      expect.objectContaining({ resolveOnComplete: true })
    );
  });

  it("treats a real remote_url as an auth-backed remote", async () => {
    withConfig({ remote_url: "lores://lore.example.com" });

    expect(await detectLocalOnlyFromConfig(REPO_PATH)).toBe(false);
    // Detection reads remote_url only; identity is not consulted.
    expect(awaitLoreInvokeMock).toHaveBeenCalledTimes(1);
  });

  it("treats the placeholder remote_url as local-only", async () => {
    withConfig({ remote_url: "lores://localhost" });

    expect(await detectLocalOnlyFromConfig(REPO_PATH)).toBe(true);
  });

  it("tolerates a trailing slash on the placeholder remote_url", async () => {
    withConfig({ remote_url: "lores://localhost/" });

    expect(await detectLocalOnlyFromConfig(REPO_PATH)).toBe(true);
  });

  it("treats the legacy urcs placeholder remote_url as local-only", async () => {
    // Repos created offline before revision 1135 persisted the urcs:// scheme
    // and were intentionally never migrated.
    withConfig({ remote_url: "urcs://localhost" });

    expect(await detectLocalOnlyFromConfig(REPO_PATH)).toBe(true);
  });

  it("tolerates a trailing slash on the legacy urcs placeholder", async () => {
    withConfig({ remote_url: "urcs://localhost/" });

    expect(await detectLocalOnlyFromConfig(REPO_PATH)).toBe(true);
  });

  it("treats a legacy urcs localhost remote_url with a port as a real server", async () => {
    withConfig({ remote_url: "urcs://localhost:41337" });

    expect(await detectLocalOnlyFromConfig(REPO_PATH)).toBe(false);
  });

  it("treats a localhost remote_url with a port as a real server", async () => {
    // A port means a local lore server is running: keep the auth path so the
    // server itself decides whether it's authless.
    withConfig({ remote_url: "lores://localhost:41337" });

    expect(await detectLocalOnlyFromConfig(REPO_PATH)).toBe(false);
  });

  it("treats a 127.0.0.1 remote_url as a real server", async () => {
    withConfig({ remote_url: "lore://127.0.0.1:41337" });

    expect(await detectLocalOnlyFromConfig(REPO_PATH)).toBe(false);
  });

  it("treats an IPv6 loopback remote_url as a real server", async () => {
    withConfig({ remote_url: "lore://[::1]:41337" });

    expect(await detectLocalOnlyFromConfig(REPO_PATH)).toBe(false);
  });

  it("rejects a localhost remote_url in an unrecognised scheme", async () => {
    // Only the two placeholder spellings count; lore:// is neither.
    withConfig({ remote_url: "lore://localhost" });

    expect(await detectLocalOnlyFromConfig(REPO_PATH)).toBe(false);
  });

  it("treats an absent remote_url as local-only", async () => {
    withConfig({});

    expect(await detectLocalOnlyFromConfig(REPO_PATH)).toBe(true);
  });

  it("treats a blank remote_url as local-only", async () => {
    withConfig({ remote_url: "  " });

    expect(await detectLocalOnlyFromConfig(REPO_PATH)).toBe(true);
  });

  it("treats a no-remote-configured config error as local-only", async () => {
    awaitLoreInvokeMock.mockRejectedValue(new Error("No remote configured"));

    expect(await detectLocalOnlyFromConfig(REPO_PATH)).toBe(true);
  });

  it("returns false when the config read fails", async () => {
    awaitLoreInvokeMock.mockRejectedValue(new Error("read failed"));

    expect(await detectLocalOnlyFromConfig(REPO_PATH)).toBe(false);
  });
});

// Regression (ref 22910): the cross-repo cancel calls (cancelReads,
// cancelRepositoryScans, cancelSupersededStatusReads) must only fire from the
// load that is still the latest after the normalizeRepositoryPath await.
// Before the fix a stale load (A in A→B) that resumed after B had started
// would cancel B's legitimate reads.
describe("stale load does not cancel reads", () => {
  it("skips cancel calls when superseded, runs them for the latest load", async () => {
    const { loreLoadRepository } = await import("./loreLoadRepository");

    type Deferred = {
      promise: Promise<string>;
      resolve: (v: string) => void;
    };
    const makeDeferred = (): Deferred => {
      let resolve!: (v: string) => void;
      const promise = new Promise<string>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };

    const deferredA = makeDeferred();
    const deferredB = makeDeferred();
    const deferreds = [deferredA, deferredB];
    let callIndex = 0;

    (globalThis as { window?: unknown }).window ??= {};
    (window as { api?: unknown }).api = {
      normalizeRepositoryPath: () => deferreds[callIndex++].promise,
      loadRepository: () => Promise.resolve(true),
      getPathBasename: (p: string) => Promise.resolve(p.split("/").pop()!),
      loreCancel: vi.fn(),
    };

    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) => {
        if (options.args.loreLibCall === "repositoryStatus") {
          options.onEvent?.({
            tag: LoreEventTag.REPOSITORY_STATUS_REVISION,
            data: { repository: "repo-id", revisionLocal: "r1" },
          } as unknown as LoreEvent);
        }
        return Promise.resolve({ status: 0 });
      }
    );

    const getState = () => ({ repositories: { list: {} } }) as never;
    const dispatch = (() => undefined) as never;

    cancelReadsMock.mockClear();
    cancelRepositoryScansMock.mockClear();
    cancelSupersededStatusReadsMock.mockClear();

    // Dispatch A (repo /repoA), then B (repo /repoB). Both block on
    // normalizeRepositoryPath. B's dispatch advances latestRequestId,
    // making A stale.
    const runA = loreLoadRepository({
      path: "/repoA",
      localOnly: true,
    })(dispatch, getState, undefined);

    const runB = loreLoadRepository({
      path: "/repoB",
      localOnly: true,
    })(dispatch, getState, undefined);

    // Let both thunks reach their normalizeRepositoryPath await.
    await Promise.resolve();

    // Resolve A (the stale load) first. It resumes, finds
    // latestRequestId !== its own requestId, and must skip the cancel block.
    deferredA.resolve("/repoA");
    await Promise.resolve();
    // Flush microtasks so A's continuation runs fully.
    await new Promise((r) => setTimeout(r, 0));

    expect(cancelReadsMock).not.toHaveBeenCalled();
    expect(cancelRepositoryScansMock).not.toHaveBeenCalled();
    expect(cancelSupersededStatusReadsMock).not.toHaveBeenCalled();

    // Now resolve B (the latest load). It should invoke the cancel functions.
    deferredB.resolve("/repoB");
    await new Promise((r) => setTimeout(r, 0));

    const [a, b] = await Promise.all([runA, runB]);

    // A was superseded — it rejects at the final latestRequestId guard.
    expect(a.meta.requestStatus).toBe("rejected");

    // B is the latest — it fulfils and invoked the cancel functions.
    expect(b.meta.requestStatus).toBe("fulfilled");
    expect(cancelReadsMock).toHaveBeenCalledWith(
      "branchList",
      expect.any(Function)
    );
    expect(cancelReadsMock).toHaveBeenCalledWith(
      "revisionHistory",
      expect.any(Function)
    );
    expect(cancelRepositoryScansMock).toHaveBeenCalled();
    expect(cancelSupersededStatusReadsMock).toHaveBeenCalled();
  });
});

describe("a background activate:false refresh never supersedes an activating load", () => {
  // applyRepositoryView's deferred reconciliation refresh is exactly this
  // shape: activate:false, fire-and-forget, can land well after it started.
  // Before the fix, its top-level dispatch still advanced the global
  // latestRequestId cursor, so a real activating load of a different
  // repository racing it could be rejected as superseded even though it was
  // the more recent user intent.
  it("still fulfils the activating load even when the background refresh resolves after it starts", async () => {
    const { loreLoadRepository } = await import("./loreLoadRepository");

    type Deferred = {
      promise: Promise<string>;
      resolve: (v: string) => void;
    };
    const makeDeferred = (): Deferred => {
      let resolve!: (v: string) => void;
      const promise = new Promise<string>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };

    const deferredBackground = makeDeferred();
    const deferredActivating = makeDeferred();
    const deferreds = [deferredBackground, deferredActivating];
    let callIndex = 0;

    (globalThis as { window?: unknown }).window ??= {};
    (window as { api?: unknown }).api = {
      normalizeRepositoryPath: () => deferreds[callIndex++].promise,
      loadRepository: () => Promise.resolve(true),
      getPathBasename: (p: string) => Promise.resolve(p.split("/").pop()!),
      loreCancel: vi.fn(),
    };

    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) => {
        if (options.args.loreLibCall === "repositoryStatus") {
          options.onEvent?.({
            tag: LoreEventTag.REPOSITORY_STATUS_REVISION,
            data: { repository: "repo-id", revisionLocal: "r1" },
          } as unknown as LoreEvent);
        }
        return Promise.resolve({ status: 0 });
      }
    );

    const getState = () => ({ repositories: { list: {} } }) as never;
    const dispatch = (() => undefined) as never;

    // Background refresh for repo A dispatched first (the deferred
    // reconciliation), then the user starts an activating load of repo B.
    const runBackground = loreLoadRepository({
      path: "/repoA",
      localOnly: true,
      activate: false,
    })(dispatch, getState, undefined);

    const runActivating = loreLoadRepository({
      path: "/repoB",
      localOnly: true,
    })(dispatch, getState, undefined);

    await Promise.resolve();

    // Resolve the background refresh first, even though it was dispatched
    // first and B started after it — its completion landing late is exactly
    // the scenario that used to steal the cursor from B.
    deferredBackground.resolve("/repoA");
    await new Promise((r) => setTimeout(r, 0));

    deferredActivating.resolve("/repoB");
    await new Promise((r) => setTimeout(r, 0));

    const [background, activating] = await Promise.all([
      runBackground,
      runActivating,
    ]);

    expect(activating.meta.requestStatus).toBe("fulfilled");
    // The background refresh never contends for the cursor either way, so
    // its own result still lands.
    expect(background.meta.requestStatus).toBe("fulfilled");
  });

  // Per-repository cursor: an older background load of the same repo is now
  // rejected once a newer load of it resolves, even though activate:false
  // never contends the global cursor. Both claim their repo's cursor on the
  // fast normalised-path step (reflecting dispatch order); only the status
  // read is deferred here, to match where the real delay lives.
  it("rejects an older background load of the same repository once a newer load of it resolves", async () => {
    const { loreLoadRepository } = await import("./loreLoadRepository");

    type Deferred = {
      promise: Promise<{ status: number }>;
      resolve: (v: { status: number }) => void;
    };
    const makeDeferred = (): Deferred => {
      let resolve!: (v: { status: number }) => void;
      const promise = new Promise<{ status: number }>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };

    const statusDeferredBackground = makeDeferred();
    const statusDeferredActivating = makeDeferred();
    const statusDeferreds = [
      statusDeferredBackground,
      statusDeferredActivating,
    ];
    let statusCallIndex = 0;

    (globalThis as { window?: unknown }).window ??= {};
    (window as { api?: unknown }).api = {
      normalizeRepositoryPath: (p: string) => Promise.resolve(p),
      loadRepository: () => Promise.resolve(true),
      getPathBasename: (p: string) => Promise.resolve(p.split("/").pop()!),
      loreCancel: vi.fn(),
    };

    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) => {
        if (options.args.loreLibCall === "repositoryStatus") {
          options.onEvent?.({
            tag: LoreEventTag.REPOSITORY_STATUS_REVISION,
            data: { repository: "repo-id", revisionLocal: "r1" },
          } as unknown as LoreEvent);
          return statusDeferreds[statusCallIndex++].promise;
        }
        return Promise.resolve({ status: 0 });
      }
    );

    const getState = () => ({ repositories: { list: {} } }) as never;
    const dispatch = (() => undefined) as never;

    // Dispatched first — e.g. applyRepositoryView's deferred reconciliation
    // refresh for a repo the user then immediately reopens.
    const runBackground = loreLoadRepository({
      path: REPO_PATH,
      localOnly: true,
      activate: false,
    })(dispatch, getState, undefined);

    // Dispatched second, for the same repository — an activating load
    // claims the per-repository cursor, making the background load stale.
    const runActivating = loreLoadRepository({
      path: REPO_PATH,
      localOnly: true,
    })(dispatch, getState, undefined);

    await Promise.resolve();
    await Promise.resolve();

    statusDeferredActivating.resolve({ status: 0 });
    await new Promise((r) => setTimeout(r, 0));

    statusDeferredBackground.resolve({ status: 0 });
    await new Promise((r) => setTimeout(r, 0));

    const [background, activating] = await Promise.all([
      runBackground,
      runActivating,
    ]);

    expect(activating.meta.requestStatus).toBe("fulfilled");
    expect(background.meta.requestStatus).toBe("rejected");
    expect(background.payload).toBe("superseded");
  });
});

describe("per-repository claim ordering survives timing, not just dispatch order", () => {
  const stubApi = () => {
    (globalThis as { window?: unknown }).window ??= {};
    (window as { api?: unknown }).api = {
      loadRepository: () => Promise.resolve(true),
      getPathBasename: (p: string) => Promise.resolve(p.split("/").pop()!),
      loreCancel: vi.fn(),
    };
  };

  const resolveStatusImmediately = () => {
    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) => {
        if (options.args.loreLibCall === "repositoryStatus") {
          options.onEvent?.({
            tag: LoreEventTag.REPOSITORY_STATUS_REVISION,
            data: { repository: "repo-id", revisionLocal: "r1" },
          } as unknown as LoreEvent);
        }
        return Promise.resolve({ status: 0 });
      }
    );
  };

  // The claim write happens right after normalizeRepositoryPath — seq,
  // assigned at dispatch before that await, orders claims, not whichever
  // normalization resolves first. Deferring the OLDER load's normalization
  // (not its status read, as the test above does) pins that down too.
  it("rejects an older background load even when its own normalization resolves after a newer load's", async () => {
    const { loreLoadRepository } = await import("./loreLoadRepository");
    stubApi();
    resolveStatusImmediately();

    type Deferred = {
      promise: Promise<string>;
      resolve: (v: string) => void;
    };
    const makeDeferred = (): Deferred => {
      let resolve!: (v: string) => void;
      const promise = new Promise<string>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };

    const normalizeDeferredOlder = makeDeferred();
    const normalizeDeferreds = [normalizeDeferredOlder];
    let normalizeCallIndex = 0;
    (
      window as { api: { normalizeRepositoryPath: unknown } }
    ).api.normalizeRepositoryPath = (p: string) =>
      normalizeCallIndex++ === 0
        ? normalizeDeferreds[0].promise
        : Promise.resolve(p);

    const getState = () => ({ repositories: { list: {} } }) as never;
    const dispatch = (() => undefined) as never;

    // Dispatched first, but its normalization is the one left pending below.
    const runOlder = loreLoadRepository({
      path: REPO_PATH,
      localOnly: true,
      activate: false,
    })(dispatch, getState, undefined);

    // Dispatched second, same repository, normalizes immediately and claims
    // the slot while the older load is still stuck on its own normalization.
    const runNewer = loreLoadRepository({
      path: REPO_PATH,
      localOnly: true,
      activate: false,
    })(dispatch, getState, undefined);

    const newer = await runNewer;
    expect(newer.meta.requestStatus).toBe("fulfilled");

    // Only now does the older load's normalization resolve — after the
    // newer one already claimed and fulfilled.
    normalizeDeferredOlder.resolve(REPO_PATH);

    // Rejects before even invoking repositoryStatus: by the time it resolves
    // it's the sole awaiter of an already-superseded queue key, so the dedup
    // short-circuit aborts it instead of reaching rejectWithValue("superseded")
    // — either way, it never claims the slot back from the newer load.
    const older = await runOlder;
    expect(older.meta.requestStatus).toBe("rejected");
    expect((older as unknown as { error: { name: string } }).error.name).toBe(
      "AbortError"
    );
  });

  // A reauth re-dispatch passes its parent's seq through _parentSeq, so it
  // must keep using it — not draw a fresh, newer one — or a stale reauth
  // pass could reclaim a slot a real newer load already won.
  it("treats a passed _parentSeq as the parent's original seq, not a new one", async () => {
    const { loreLoadRepository } = await import("./loreLoadRepository");
    stubApi();
    resolveStatusImmediately();
    (
      window as { api: { normalizeRepositoryPath: unknown } }
    ).api.normalizeRepositoryPath = (p: string) => Promise.resolve(p);

    const getState = () => ({ repositories: { list: {} } }) as never;
    const dispatch = (() => undefined) as never;

    const parent = loreLoadRepository({
      path: REPO_PATH,
      localOnly: true,
      activate: false,
    })(dispatch, getState, undefined);
    const parentRequestId = (parent as unknown as { requestId: string })
      .requestId;
    await parent;

    // A newer background load of the same repository claims the slot.
    const newer = await loreLoadRepository({
      path: REPO_PATH,
      localOnly: true,
      activate: false,
    })(dispatch, getState, undefined);
    expect(newer.meta.requestStatus).toBe("fulfilled");

    // Simulates the reauth re-dispatch pattern directly: same path,
    // _parentRequestId/_parentSeq pointing back at the now-settled parent
    // (the first dispatch in this test, so seq 1) rather than drawing a
    // fresh one.
    const reauthRedispatch = await loreLoadRepository({
      path: REPO_PATH,
      localOnly: true,
      activate: false,
      _parentRequestId: parentRequestId,
      _parentSeq: 1,
    })(dispatch, getState, undefined);

    expect(reauthRedispatch.meta.requestStatus).toBe("rejected");
    expect(
      (reauthRedispatch as unknown as { error: { name: string } }).error.name
    ).toBe("AbortError");
  });
});

describe("forceCheckAuth on an authless server", () => {
  const AUTHLESS_MESSAGE = "No authentication configured on server";
  const AUTHLESS_COMPLETE = {
    tag: LoreEventTag.COMPLETE,
    data: { status: -1, error: { message: AUTHLESS_MESSAGE } },
  } as unknown as LoreEvent;

  const loadWith = async ({
    userInfoEvents,
    loginError,
    authToken,
  }: {
    userInfoEvents: LoreEvent[];
    loginError: Error;
    authToken?: string;
  }) => {
    const { loreLoadRepository } = await import("./loreLoadRepository");

    (globalThis as { window?: unknown }).window ??= {};
    (window as { api?: unknown }).api = {
      normalizeRepositoryPath: (p: string) => Promise.resolve(p),
      loadRepository: () => Promise.resolve(true),
      getPathBasename: (p: string) => Promise.resolve(p.split("/").pop()!),
      loreCancel: vi.fn(),
    };

    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) => {
        switch (options.args.loreLibCall) {
          case "repositoryConfigGet":
            options.onEvent?.(
              configEvent("remote_url", "lores://localhost:41337")
            );
            return Promise.resolve({ status: 0 });
          case "authLocalUserInfo":
            userInfoEvents.forEach((e) => options.onEvent?.(e));
            return Promise.reject(new Error(AUTHLESS_MESSAGE));
          case "authLoginInteractive":
          case "authLoginWithToken":
            return Promise.reject(loginError);
          case "repositoryStatus":
            options.onEvent?.({
              tag: LoreEventTag.REPOSITORY_STATUS_REVISION,
              data: { repository: "repo-id", revisionLocal: "r1" },
            } as unknown as LoreEvent);
            return Promise.resolve({ status: 0 });
          default:
            return Promise.resolve({ status: 0 });
        }
      }
    );

    const getState = () => ({ repositories: { list: {} } }) as never;
    const dispatch = (() => undefined) as never;

    return loreLoadRepository({
      path: REPO_PATH,
      authToken,
      forceCheckAuth: true,
    })(dispatch, getState, undefined);
  };

  const loginCalls = () =>
    awaitLoreInvokeMock.mock.calls.filter(
      ([options]: [AwaitLoreInvokeOptions<unknown>]) =>
        options.args.loreLibCall === "authLoginInteractive" ||
        options.args.loreLibCall === "authLoginWithToken"
    );

  it("loads as authless without a login when authLocalUserInfo completes with the error message", async () => {
    const result = await loadWith({
      userInfoEvents: [AUTHLESS_COMPLETE],
      loginError: new Error("login should not run"),
    });

    expect(loginCalls()).toHaveLength(0);
    expect(result.meta.requestStatus).toBe("fulfilled");
    expect(result.payload).toMatchObject({ isAuthless: true });
  });

  it("falls back to authless when interactive login reports no remote configured", async () => {
    const result = await loadWith({
      userInfoEvents: [],
      loginError: new Error("No remote configured"),
    });

    expect(loginCalls().map(([o]) => o.args.loreLibCall)).toEqual([
      "authLoginInteractive",
    ]);
    expect(result.meta.requestStatus).toBe("fulfilled");
    expect(result.payload).toMatchObject({ isAuthless: true });
  });

  it("loads as authless when the reply arrives before any events", async () => {
    const result = await loadWith({
      userInfoEvents: [],
      loginError: new Error(AUTHLESS_MESSAGE),
    });

    expect(loginCalls()).toHaveLength(1);
    expect(result.meta.requestStatus).toBe("fulfilled");
    expect(result.payload).toMatchObject({ isAuthless: true });
  });

  it("loads as authless when token login reports no authentication", async () => {
    const result = await loadWith({
      userInfoEvents: [],
      loginError: new Error(AUTHLESS_MESSAGE),
      authToken: "api-key",
    });

    expect(loginCalls()[0][0].args.loreLibCall).toBe("authLoginWithToken");
    expect(result.meta.requestStatus).toBe("fulfilled");
    expect(result.payload).toMatchObject({ isAuthless: true });
  });

  it("still rejects when login fails for another reason", async () => {
    const result = await loadWith({
      userInfoEvents: [],
      loginError: new Error("Login cancelled by user"),
    });

    expect(result.meta.requestStatus).toBe("rejected");
    expect((result as { error: { message: string } }).error.message).toBe(
      "Login cancelled by user"
    );
  });
});

// Regression (ref 23020): a background refresh opened the browser login.
describe("browser login on an expired token", () => {
  const NOT_AUTHENTICATED_LOG = {
    tag: LoreEventTag.LOG,
    data: { location: "lorecore::error", message: "Not authenticated" },
  } as unknown as LoreEvent;
  const NOT_AUTHENTICATED_COMPLETE = {
    tag: LoreEventTag.COMPLETE,
    data: { status: 16 },
  } as unknown as LoreEvent;
  // What lore 0.15+ sends for a remote status read without a valid login: no
  // LOG, status 0. A local read zeroes these fields, so it never sees them.
  const UNAUTHENTICATED_REVISION = {
    tag: LoreEventTag.REPOSITORY_STATUS_REVISION,
    data: {
      repository: "repo-id",
      revisionLocal: "r1",
      remoteAvailable: false,
      remoteAuthorized: false,
      remoteUnauthenticated: true,
    },
  } as unknown as LoreEvent;

  const sessionToken = (sessionValid: boolean, user = "alice") =>
    ({
      tag: LoreEventTag.AUTH_USER_TOKEN,
      data: {
        id: `user-${user}`,
        name: user === "alice" ? "Alice Smith" : "Bob Jones",
        preferredUsername: user,
        expires: Date.now() - 60 * 1000,
        refreshExpires: sessionValid ? Date.now() + 24 * 60 * 60 * 1000 : 0,
        refreshable: sessionValid,
        sessionValid,
      },
    }) as unknown as LoreEvent;

  // Status stays "not authenticated" until a login runs, forcing the reauth
  // pass. With `session`, authLocalUserInfo reports that token state instead,
  // and a valid session counts as signed in. "validButRefused" reports a valid
  // session the server still refuses until a login, after which bob is signed
  // in; `refusedAfterLogin` keeps the server refusing even then.
  // `whileStatusPending` runs before the first refused status read settles.
  // `statusSignal: "log"` refuses the status read the way older lore did;
  // "flagThenError" sends the flag, then fails the read for another reason.
  const load = async ({
    session,
    refusedAfterLogin,
    whileStatusPending,
    statusSignal = "flag",
    ...arg
  }: {
    background?: boolean;
    allowInteractiveLogin?: boolean;
    operationSettledByCaller?: boolean;
    forceCheckAuth?: boolean;
    localStatus?: boolean;
    authToken?: string;
    session?: "invalid" | "expiredButValid" | "validButRefused";
    refusedAfterLogin?: boolean;
    whileStatusPending?: () => Promise<unknown>;
    statusSignal?: "flag" | "log" | "flagThenError";
  }) => {
    const { loreLoadRepository } = await import("./loreLoadRepository");

    (globalThis as { window?: unknown }).window ??= {};
    (window as { api?: unknown }).api = {
      normalizeRepositoryPath: (p: string) => Promise.resolve(p),
      loadRepository: () => Promise.resolve(true),
      getPathBasename: (p: string) => Promise.resolve(p.split("/").pop()!),
      loreCancel: vi.fn(),
    };

    let loggedIn = session === "expiredButValid";
    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) => {
        switch (options.args.loreLibCall) {
          case "repositoryConfigGet":
            options.onEvent?.(
              configEvent("remote_url", "lores://lore.example.com")
            );
            return Promise.resolve({ status: 0 });
          case "authLocalUserInfo":
            if (session) {
              options.onEvent?.(
                sessionToken(
                  session !== "invalid",
                  loggedIn && session === "validButRefused" ? "bob" : "alice"
                )
              );
              options.onEvent?.({
                tag: LoreEventTag.COMPLETE,
                data: { status: 0 },
              } as unknown as LoreEvent);
              return Promise.resolve({ status: 0 });
            }
            options.onEvent?.(NOT_AUTHENTICATED_COMPLETE);
            return Promise.reject(new Error("Not authenticated"));
          case "authLoginInteractive":
          case "authLoginWithToken":
            loggedIn = !refusedAfterLogin;
            return Promise.resolve({ status: 0 });
          case "repositoryInfo":
            if (!loggedIn) {
              return Promise.reject(new Error("Not authenticated"));
            }
            options.onEvent?.({
              tag: LoreEventTag.REPOSITORY_DATA,
              data: {
                remoteUrl: "lore.example.com",
                name: "repo",
                creator: "alice",
                defaultBranch: "branch-id-trunk",
                defaultBranchName: "trunk",
              },
            } as unknown as LoreEvent);
            return Promise.resolve({ status: 0 });
          case "repositoryStatus":
            if (!loggedIn && options.args.repositoryPath === REPO_PATH) {
              const pending = whileStatusPending?.() ?? Promise.resolve();
              whileStatusPending = undefined;
              return pending.then(() => {
                if (statusSignal === "flag") {
                  options.onEvent?.(UNAUTHENTICATED_REVISION);
                  return { status: 0 };
                }
                if (statusSignal === "flagThenError") {
                  options.onEvent?.(UNAUTHENTICATED_REVISION);
                  throw new Error("Lore worker exited");
                }
                options.onEvent?.(NOT_AUTHENTICATED_LOG);
                throw new Error("Not authenticated");
              });
            }
            options.onEvent?.({
              tag: LoreEventTag.REPOSITORY_STATUS_REVISION,
              data: { repository: "repo-id", revisionLocal: "r1" },
            } as unknown as LoreEvent);
            return Promise.resolve({ status: 0 });
          default:
            return Promise.resolve({ status: 0 });
        }
      }
    );

    const getState = () => ({ repositories: { list: {} } }) as never;
    // Runs the reauth re-dispatch for real, so a dropped flag is caught.
    const dispatched: { arg: unknown }[] = [];
    const dispatch = ((action: unknown) => {
      if (typeof action === "function") {
        return action(dispatch, getState, undefined);
      }
      const meta = (action as { meta?: { arg?: unknown } }).meta;
      if (meta?.arg) dispatched.push({ arg: meta.arg });
      return action;
    }) as never;

    const result = await loreLoadRepository({ path: REPO_PATH, ...arg })(
      dispatch,
      getState,
      undefined
    );
    return { result, dispatched };
  };

  const interactiveLogins = () =>
    awaitLoreInvokeMock.mock.calls.filter(
      ([options]: [AwaitLoreInvokeOptions<unknown>]) =>
        options.args.loreLibCall === "authLoginInteractive"
    );

  it("does not open it for a background refresh", async () => {
    const { result } = await load({ background: true });

    expect(interactiveLogins()).toHaveLength(0);
    expect(result.meta.requestStatus).toBe("rejected");
    expect((result as { error: { name: string } }).error.name).toBe(
      "NotAuthenticatedError"
    );
  });

  const logins = () =>
    awaitLoreInvokeMock.mock.calls.filter(
      ([options]: [AwaitLoreInvokeOptions<unknown>]) =>
        options.args.loreLibCall === "authLoginInteractive" ||
        options.args.loreLibCall === "authLoginWithToken"
    );

  it("[sessionValid] does not open it for a background refresh on an invalid session", async () => {
    const { result } = await load({
      background: true,
      forceCheckAuth: true,
      session: "invalid",
    });

    expect(interactiveLogins()).toHaveLength(0);
    expect(result.meta.requestStatus).toBe("rejected");
    expect((result as { error: { name: string } }).error.name).toBe(
      "NotAuthenticatedError"
    );
  });

  it("[sessionValid] opens it for a foreground load on an invalid session", async () => {
    const { result } = await load({
      background: false,
      forceCheckAuth: true,
      session: "invalid",
    });

    expect(interactiveLogins()).toHaveLength(1);
    expect(result.meta.requestStatus).toBe("fulfilled");
  });

  it("[sessionValid] skips the reauth path for a background refresh on an expired but valid session", async () => {
    const { result } = await load({
      background: true,
      forceCheckAuth: true,
      session: "expiredButValid",
    });

    expect(logins()).toHaveLength(0);
    expect(result.meta.requestStatus).toBe("fulfilled");
    expect(result.payload).toMatchObject({
      currentUser: { id: "user-alice", name: "Alice Smith" },
    });
  });

  const tokenLogins = () =>
    awaitLoreInvokeMock.mock.calls.filter(
      ([options]: [AwaitLoreInvokeOptions<unknown>]) =>
        options.args.loreLibCall === "authLoginWithToken"
    );

  it("[sessionValid] offers the login once when the server refuses a valid session", async () => {
    const { result } = await load({
      forceCheckAuth: true,
      session: "validButRefused",
    });

    expect(interactiveLogins()).toHaveLength(1);
    expect(result.meta.requestStatus).toBe("fulfilled");
    // The identity is read after the login, not from the refused session.
    expect(result.payload).toMatchObject({
      currentUser: { id: "user-bob", name: "Bob Jones" },
    });
  });

  const repositoryInfoCalls = () =>
    awaitLoreInvokeMock.mock.calls
      .map(([options]: [AwaitLoreInvokeOptions<unknown>]) => options)
      .filter((options) => options.args.loreLibCall === "repositoryInfo");

  it("[sessionValid] reads the repository info again after the retry login", async () => {
    const { result } = await load({
      forceCheckAuth: true,
      session: "validButRefused",
    });

    expect(result.meta.requestStatus).toBe("fulfilled");
    expect(result.payload).toMatchObject({
      serverUrl: "lores://lore.example.com",
      defaultBranch: "branch-id-trunk",
      defaultBranchName: "trunk",
    });
    const calls = repositoryInfoCalls();
    expect(calls).toHaveLength(2);
    // The read on the refused session is stopped before the login.
    expect(calls[0].signal?.aborted).toBe(true);
    expect(calls[1].signal?.aborted).toBe(false);
  });

  it("[sessionValid] stops the early reads when a background refresh refuses to log in", async () => {
    const { result } = await load({
      background: true,
      forceCheckAuth: true,
      session: "validButRefused",
    });

    expect(result.meta.requestStatus).toBe("rejected");
    const calls = repositoryInfoCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0].signal?.aborted).toBe(true);
  });

  it("[sessionValid] stops the early reads when the server still refuses after the login", async () => {
    const { result } = await load({
      forceCheckAuth: true,
      session: "validButRefused",
      refusedAfterLogin: true,
    });

    expect(result.meta.requestStatus).toBe("rejected");
    const calls = repositoryInfoCalls();
    expect(calls).toHaveLength(2);
    expect(calls.every((options) => options.signal?.aborted)).toBe(true);
  });

  it("[sessionValid] rejects after one login when the server still refuses the session", async () => {
    const { result } = await load({
      forceCheckAuth: true,
      session: "validButRefused",
      refusedAfterLogin: true,
    });

    expect(interactiveLogins()).toHaveLength(1);
    expect(result.meta.requestStatus).toBe("rejected");
    expect((result as { error: { name: string } }).error.name).toBe(
      "NotAuthenticatedError"
    );
  });

  it("[sessionValid] does not open it for a background refresh when the server refuses a valid session", async () => {
    const { result } = await load({
      background: true,
      forceCheckAuth: true,
      session: "validButRefused",
    });

    expect(logins()).toHaveLength(0);
    expect(result.meta.requestStatus).toBe("rejected");
    expect((result as { error: { name: string } }).error.name).toBe(
      "NotAuthenticatedError"
    );
  });

  it("[sessionValid] retries with the API key when the server refuses a valid session", async () => {
    const { result } = await load({
      background: true,
      forceCheckAuth: true,
      authToken: "api-key-value",
      session: "validButRefused",
    });

    expect(interactiveLogins()).toHaveLength(0);
    expect(tokenLogins()).toHaveLength(1);
    expect(result.meta.requestStatus).toBe("fulfilled");
  });

  it("[sessionValid] does not retry the login once a newer activating load supersedes it", async () => {
    const { loreLoadRepository } = await import("./loreLoadRepository");
    const { result } = await load({
      forceCheckAuth: true,
      session: "validButRefused",
      whileStatusPending: () =>
        loreLoadRepository({ path: "/other-repo", localOnly: true })(
          (() => undefined) as never,
          () => ({ repositories: { list: {} } }) as never,
          undefined
        ),
    });

    expect(logins()).toHaveLength(0);
    expect(result.meta.requestStatus).toBe("rejected");
    expect(result.payload).toBe("superseded");
  });

  it("keeps the background flag on the reauth re-dispatch", async () => {
    const { dispatched } = await load({ background: true });

    expect(dispatched).toContainEqual({
      arg: expect.objectContaining({ forceCheckAuth: true, background: true }),
    });
  });

  // On the LOG: a local read never carries the flag.
  it("reads status from the server again on the reauth re-dispatch", async () => {
    const { dispatched } = await load({
      localStatus: true,
      statusSignal: "log",
    });

    const reauth = dispatched.find(
      (d) => (d.arg as { forceCheckAuth?: boolean }).forceCheckAuth
    );
    expect(reauth?.arg).not.toHaveProperty("localStatus");
    const statusGlobalArgs = awaitLoreInvokeMock.mock.calls
      .map(([options]: [AwaitLoreInvokeOptions<unknown>]) => options.args)
      .filter((args) => args.loreLibCall === "repositoryStatus")
      .map((args) => args.loreGlobalArgs);
    expect(statusGlobalArgs[0]).toEqual({ local: true });
    expect(statusGlobalArgs.slice(1).length).toBeGreaterThan(0);
    for (const globalArgs of statusGlobalArgs.slice(1)) {
      expect(globalArgs?.local).toBeUndefined();
    }
  });

  it("reads status from the server on a forceCheckAuth load", async () => {
    await load({ forceCheckAuth: true, session: "expiredButValid" });

    const statusCalls = awaitLoreInvokeMock.mock.calls.filter(
      ([options]: [AwaitLoreInvokeOptions<unknown>]) =>
        options.args.loreLibCall === "repositoryStatus"
    );
    expect(statusCalls.length).toBeGreaterThan(0);
    for (const [options] of statusCalls) {
      expect(options.args.loreGlobalArgs?.local).toBeUndefined();
    }
  });

  it("keeps a caller-settled operation on the reauth re-dispatch", async () => {
    const { dispatched } = await load({
      background: true,
      operationSettledByCaller: true,
    });

    expect(dispatched).toContainEqual({
      arg: expect.objectContaining({
        forceCheckAuth: true,
        operationSettledByCaller: true,
      }),
    });
  });

  // Status read and login wait on gates so the run can be aborted mid-flight.
  const startReauth = async (
    path: string,
    gates: { status?: Promise<void>; login?: Promise<void> }
  ) => {
    const { loreLoadRepository } = await import("./loreLoadRepository");
    const loadInMain = vi.fn(() => Promise.resolve(true));
    (globalThis as { window?: unknown }).window ??= {};
    (window as { api?: unknown }).api = {
      normalizeRepositoryPath: (p: string) => Promise.resolve(p),
      loadRepository: loadInMain,
      getPathBasename: (p: string) => Promise.resolve(p.split("/").pop()!),
      loreCancel: vi.fn(),
    };

    let loggedIn = false;
    let statusGate = gates.status;
    awaitLoreInvokeMock.mockImplementation(
      async (options: AwaitLoreInvokeOptions<unknown>) => {
        switch (options.args.loreLibCall) {
          case "repositoryConfigGet":
            options.onEvent?.(
              configEvent("remote_url", "lores://lore.example.com")
            );
            return { status: 0 };
          case "authLocalUserInfo":
            options.onEvent?.(NOT_AUTHENTICATED_COMPLETE);
            throw new Error("Not authenticated");
          case "authLoginInteractive":
            await gates.login;
            loggedIn = true;
            return { status: 0 };
          case "repositoryStatus": {
            const gate = statusGate;
            statusGate = undefined;
            await gate;
            if (!loggedIn) {
              options.onEvent?.(UNAUTHENTICATED_REVISION);
              return { status: 0 };
            }
            options.onEvent?.({
              tag: LoreEventTag.REPOSITORY_STATUS_REVISION,
              data: { repository: "repo-id", revisionLocal: "r1" },
            } as unknown as LoreEvent);
            return { status: 0 };
          }
          default:
            return { status: 0 };
        }
      }
    );

    const getState = () => ({ repositories: { list: {} } }) as never;
    const children: (Promise<{ meta: { aborted?: boolean } }> & {
      abort: ReturnType<typeof vi.fn>;
    })[] = [];
    const dispatch = ((action: unknown) => {
      if (typeof action !== "function") return action;
      const child = action(dispatch, getState, undefined);
      if (child?.arg?.forceCheckAuth) {
        child.abort = vi.fn(child.abort);
        children.push(child);
      }
      return child;
    }) as never;

    const run = loreLoadRepository({ path })(dispatch, getState, undefined);
    return { run, children, loadInMain };
  };

  it("f2: does not redispatch when the parent is already aborted", async () => {
    let release!: () => void;
    const { run, children, loadInMain } = await startReauth("/repoF2Before", {
      status: new Promise((r) => (release = r)),
    });
    await vi.waitFor(() =>
      expect(
        awaitLoreInvokeMock.mock.calls.some(
          ([options]: [AwaitLoreInvokeOptions<unknown>]) =>
            options.args.loreLibCall === "repositoryStatus"
        )
      ).toBe(true)
    );

    run.abort();
    release();
    await run;
    await new Promise((r) => setTimeout(r, 20));

    expect(children).toHaveLength(0);
    expect(loadInMain).not.toHaveBeenCalled();
  });

  it("f2: aborts the pending redispatch with the parent", async () => {
    let release!: () => void;
    const { run, children, loadInMain } = await startReauth("/repoF2During", {
      login: new Promise((r) => (release = r)),
    });
    await vi.waitFor(() => expect(interactiveLogins()).toHaveLength(1));
    expect(children).toHaveLength(1);

    run.abort();
    expect(children[0].abort).toHaveBeenCalledTimes(1);
    release();
    const child = await children[0];
    await new Promise((r) => setTimeout(r, 20));

    expect(child.meta.aborted).toBe(true);
    expect(loadInMain).not.toHaveBeenCalled();
  });

  it("f2: stops forwarding aborts once the redispatch settles", async () => {
    const { run, children, loadInMain } = await startReauth("/repoF2After", {});

    const result = await run;
    expect(result.meta.requestStatus).toBe("fulfilled");
    expect(loadInMain).toHaveBeenCalledTimes(1);

    run.abort();
    expect(children).toHaveLength(1);
    expect(children[0].abort).not.toHaveBeenCalled();
  });

  it("unauthenticated flag: a background remote read rejects as not authenticated after the forced pass", async () => {
    const { result, dispatched } = await load({ background: true });

    expect(dispatched).toContainEqual({
      arg: expect.objectContaining({ forceCheckAuth: true, background: true }),
    });
    expect(logins()).toHaveLength(0);
    expect(result.meta.requestStatus).toBe("rejected");
    expect((result as { error: { name: string } }).error.name).toBe(
      "NotAuthenticatedError"
    );
  });

  it("unauthenticated flag: older lore's not-authenticated LOG still rejects a background refresh", async () => {
    const { result, dispatched } = await load({
      background: true,
      statusSignal: "log",
    });

    expect(dispatched).toContainEqual({
      arg: expect.objectContaining({ forceCheckAuth: true, background: true }),
    });
    expect(logins()).toHaveLength(0);
    expect((result as { error: { name: string } }).error.name).toBe(
      "NotAuthenticatedError"
    );
  });

  it("unauthenticated flag: a read that fails after sending it rejects with its own error", async () => {
    const { result, dispatched } = await load({
      background: true,
      statusSignal: "flagThenError",
    });

    expect(dispatched).not.toContainEqual({
      arg: expect.objectContaining({ forceCheckAuth: true }),
    });
    expect(logins()).toHaveLength(0);
    expect(result.meta.requestStatus).toBe("rejected");
    expect((result as { error: { message: string } }).error.message).toBe(
      "Lore worker exited"
    );
  });

  it("unauthenticated flag: is ignored on a local status read", async () => {
    const { result, dispatched } = await load({
      background: true,
      localStatus: true,
    });

    expect(dispatched).not.toContainEqual({
      arg: expect.objectContaining({ forceCheckAuth: true }),
    });
    expect(logins()).toHaveLength(0);
    expect(result.meta.requestStatus).toBe("fulfilled");
  });

  it("unauthenticated flag: an interactive load offers the login once", async () => {
    const { result } = await load({});

    expect(interactiveLogins()).toHaveLength(1);
    expect(result.meta.requestStatus).toBe("fulfilled");
  });

  it("unauthenticated flag: an interactive load rejects after one login when the flag stays set", async () => {
    const { result } = await load({ refusedAfterLogin: true });

    expect(interactiveLogins()).toHaveLength(1);
    expect(result.meta.requestStatus).toBe("rejected");
    expect((result as { error: { name: string } }).error.name).toBe(
      "NotAuthenticatedError"
    );
  });

  it("still opens it for a load the user asked for", async () => {
    const { result } = await load({});

    expect(interactiveLogins()).toHaveLength(1);
    expect(result.meta.requestStatus).toBe("fulfilled");
  });

  it("opens it for a background load that allows interactive login", async () => {
    const { result } = await load({
      background: true,
      allowInteractiveLogin: true,
    });

    expect(interactiveLogins()).toHaveLength(1);
    expect(result.meta.requestStatus).toBe("fulfilled");
  });
});

// Regression (ref 24209): the status invoke reply travels on its own IPC
// channel and can arrive before the streamed REPOSITORY_STATUS_REVISION, which
// made the load throw on a missing revision right after a successful create.
describe("status read waits for COMPLETE", () => {
  const statusRevisionEvent = {
    tag: LoreEventTag.REPOSITORY_STATUS_REVISION,
    data: { repository: "repo-id", revisionLocal: "r1" },
  } as unknown as LoreEvent;
  const statusFileEvent = {
    tag: LoreEventTag.REPOSITORY_STATUS_FILE,
    data: { path: "a.txt" },
  } as unknown as LoreEvent;
  const completeEvent = {
    tag: LoreEventTag.COMPLETE,
    data: { status: 0 },
  } as unknown as LoreEvent;

  let statusOptions: AwaitLoreInvokeOptions<unknown> | undefined;
  let resolveStatusOnComplete: (() => void) | undefined;

  // The reply settles at once; the streamed events arrive only when the test
  // calls emitStatusStream. With resolveOnComplete the mock instead resolves on
  // the in-stream COMPLETE, like awaitLoreInvoke.
  const emitStatusStream = (): void => {
    statusOptions?.onEvent?.(statusRevisionEvent);
    statusOptions?.onEvent?.(statusFileEvent);
    statusOptions?.onEvent?.(completeEvent);
    resolveStatusOnComplete?.();
  };

  beforeEach(() => {
    statusOptions = undefined;
    resolveStatusOnComplete = undefined;

    (globalThis as { window?: unknown }).window ??= {};
    (window as { api?: unknown }).api = {
      normalizeRepositoryPath: (p: string) => Promise.resolve(p),
      loadRepository: () => Promise.resolve(true),
      getPathBasename: (p: string) => Promise.resolve(p.split("/").pop()!),
      loreCancel: vi.fn(),
    };

    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) => {
        if (options.args.loreLibCall !== "repositoryStatus") {
          return Promise.resolve({ status: 0 });
        }
        statusOptions = options;
        if (!options.resolveOnComplete) {
          return Promise.resolve({ status: 0 });
        }
        return new Promise((resolve) => {
          resolveStatusOnComplete = () => resolve({ status: 0 });
        });
      }
    );
  });

  const loadRepository = async () => {
    const { loreLoadRepository } = await import("./loreLoadRepository");
    return loreLoadRepository({ path: "/repoStatus", localOnly: true })(
      (() => undefined) as never,
      () => ({ repositories: { list: {} } }) as never,
      undefined
    );
  };

  it("loads when the reply arrives before the revision event", async () => {
    const run = loadRepository();

    await vi.waitFor(() => expect(statusOptions).toBeDefined());
    // Let a reply-resolved status read run the thunk on before any event lands.
    await new Promise((r) => setTimeout(r, 0));
    emitStatusStream();

    const result = await run;

    expect(result.meta.requestStatus).toBe("fulfilled");
    const payload = result.payload as {
      id: string;
      statusRevision: { revisionLocal: string };
      statusFiles: { path: string }[];
    };
    expect(payload.id).toBe("repo-id");
    expect(payload.statusRevision.revisionLocal).toBe("r1");
    expect(payload.statusFiles).toEqual([{ path: "a.txt" }]);
  });

  it("asks awaitLoreInvoke to resolve on COMPLETE", async () => {
    const run = loadRepository();

    await vi.waitFor(() => expect(statusOptions).toBeDefined());
    expect(statusOptions?.resolveOnComplete).toBe(true);

    emitStatusStream();
    await run;
  });

  it("rejects when COMPLETE has non-zero status", async () => {
    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) => {
        if (options.args.loreLibCall !== "repositoryStatus") {
          return Promise.resolve({ status: 0 });
        }
        statusOptions = options;
        if (!options.resolveOnComplete) {
          return Promise.resolve({ status: 0 });
        }
        return new Promise((_resolve, reject) => {
          resolveStatusOnComplete = () =>
            reject(new Error("Lore command failed"));
        });
      }
    );

    const run = loadRepository();

    await vi.waitFor(() => expect(statusOptions).toBeDefined());
    const nonZeroCompleteEvent = {
      tag: LoreEventTag.COMPLETE,
      data: { status: 1 },
    } as unknown as LoreEvent;
    statusOptions?.onEvent?.(statusRevisionEvent);
    statusOptions?.onEvent?.(statusFileEvent);
    statusOptions?.onEvent?.(nonZeroCompleteEvent);
    resolveStatusOnComplete?.();

    const result = await run;

    expect(result.meta.requestStatus).toBe("rejected");
  });

  it("rejects, adding nothing, when main refuses to load the path", async () => {
    (window.api as { loadRepository: unknown }).loadRepository = () =>
      Promise.resolve(false);
    const dispatch = vi.fn();
    const { loreLoadRepository } = await import("./loreLoadRepository");

    const run = loreLoadRepository({ path: "/repoStatus", localOnly: true })(
      dispatch as never,
      () => ({ repositories: { list: {} } }) as never,
      undefined
    );
    await vi.waitFor(() => expect(statusOptions).toBeDefined());
    emitStatusStream();
    const result = await run;

    expect(result.meta.requestStatus).toBe("rejected");
    expect(dispatch.mock.calls.map(([action]) => action?.type)).not.toContain(
      loreLoadRepository.fulfilled.type
    );
  });

  it("rejects when the invoke fails before COMPLETE", async () => {
    const error = new Error("Lore command failed");
    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) => {
        if (options.args.loreLibCall !== "repositoryStatus") {
          return Promise.resolve({ status: 0 });
        }
        statusOptions = options;
        return Promise.reject(error);
      }
    );

    const run = loadRepository();

    await vi.waitFor(() => expect(statusOptions).toBeDefined());
    const result = await run;

    expect(result.meta.requestStatus).toBe("rejected");
  });
});

describe("early repository metadata read", () => {
  it("is cancelled when the status read fails", async () => {
    const { loreLoadRepository } = await import("./loreLoadRepository");
    (globalThis as { window?: unknown }).window ??= {};
    (window as { api?: unknown }).api = {
      normalizeRepositoryPath: (p: string) => Promise.resolve(p),
      loadRepository: () => Promise.resolve(true),
      getPathBasename: (p: string) => Promise.resolve(p.split("/").pop()!),
      loreCancel: vi.fn(),
    };
    let infoSignal: AbortSignal | undefined;
    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) => {
        switch (options.args.loreLibCall) {
          case "repositoryConfigGet":
            options.onEvent?.(
              configEvent("remote_url", "lores://lore.example.com")
            );
            break;
          case "repositoryInfo":
            infoSignal = options.signal;
            return new Promise((_resolve, reject) => {
              options.signal?.addEventListener("abort", () =>
                reject(
                  Object.assign(new Error("Aborted"), { name: "AbortError" })
                )
              );
            });
          case "repositoryStatus":
            return Promise.reject(new Error("status failed"));
          default:
            return Promise.resolve({ status: 0 });
        }
      }
    );

    const result = await loreLoadRepository({
      path: REPO_PATH,
      forceCheckAuth: true,
    })(
      (() => undefined) as never,
      () => ({ repositories: { list: {} } }) as never,
      undefined
    );

    expect(result.meta.requestStatus).toBe("rejected");
    expect(infoSignal?.aborted).toBe(true);
  });

  it("is cancelled when a newer load with a different status key supersedes the open", async () => {
    const { loreLoadRepository } = await import("./loreLoadRepository");
    (globalThis as { window?: unknown }).window ??= {};
    (window as { api?: unknown }).api = {
      normalizeRepositoryPath: (p: string) => Promise.resolve(p),
      loadRepository: () => Promise.resolve(true),
      getPathBasename: (p: string) => Promise.resolve(p.split("/").pop()!),
      loreCancel: vi.fn(),
    };
    const abortError = () =>
      Object.assign(new Error("Aborted"), { name: "AbortError" });
    const infoSignals: (AbortSignal | undefined)[] = [];
    let rejectFirstStatus: ((err: Error) => void) | undefined;
    let statusCalls = 0;
    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) => {
        switch (options.args.loreLibCall) {
          case "repositoryConfigGet":
            options.onEvent?.(
              configEvent("remote_url", "lores://lore.example.com")
            );
            break;
          case "repositoryInfo":
            infoSignals.push(options.signal);
            if (infoSignals.length > 1) {
              return Promise.resolve({ status: 0 });
            }
            return new Promise((_resolve, reject) => {
              options.signal?.addEventListener("abort", () =>
                reject(abortError())
              );
            });
          case "repositoryStatus":
            if (++statusCalls === 1) {
              return new Promise((_resolve, reject) => {
                rejectFirstStatus = reject;
              });
            }
            options.onEvent?.({
              tag: LoreEventTag.REPOSITORY_STATUS_REVISION,
              data: { repository: "repo-id", revisionLocal: "r1" },
            } as unknown as LoreEvent);
            return Promise.resolve({ status: 0 });
          default:
            return Promise.resolve({ status: 0 });
        }
      }
    );
    cancelSupersededStatusReadsMock.mockImplementation(() =>
      rejectFirstStatus?.(abortError())
    );
    const getState = () => ({ repositories: { list: {} } }) as never;
    const dispatch = (() => undefined) as never;

    const first = loreLoadRepository({
      path: REPO_PATH,
      forceCheckAuth: true,
    })(dispatch, getState, undefined);
    await vi.waitFor(() => expect(rejectFirstStatus).toBeDefined());
    expect(infoSignals[0]?.aborted).toBe(false);

    const second = loreLoadRepository({
      path: REPO_PATH,
      forceCheckAuth: true,
      statusArgs: { staged: false, scan: false },
    })(dispatch, getState, undefined);

    const firstResult = await first;
    await second;

    expect(firstResult.meta.requestStatus).toBe("rejected");
    expect(infoSignals[0]?.aborted).toBe(true);
  });
});

describe("signed-in identity on an authed server", () => {
  const tokenEvent = {
    tag: LoreEventTag.AUTH_USER_TOKEN,
    data: {
      id: "user-alice",
      name: "Alice Smith",
      preferredUsername: "alice",
      expires: Date.now() + 24 * 60 * 60 * 1000,
      refreshExpires: 0,
      refreshable: false,
      sessionValid: true,
    },
  } as unknown as LoreEvent;
  const okComplete = {
    tag: LoreEventTag.COMPLETE,
    data: { status: 0 },
  } as unknown as LoreEvent;

  // Expired, but the stored refresh token lets the SDK renew it silently.
  const shortLivedAliceToken = {
    tag: LoreEventTag.AUTH_USER_TOKEN,
    data: {
      id: "user-alice",
      name: "Alice Smith",
      preferredUsername: "alice",
      expires: Date.now() - 60 * 1000,
      refreshExpires: Date.now() + 24 * 60 * 60 * 1000,
      refreshable: true,
      sessionValid: true,
    },
  } as unknown as LoreEvent;

  // What each successive authLocalUserInfo call does; the last one repeats.
  type UserInfoReply =
    | "alice"
    | "aliceShortLived"
    | "bob"
    | "signedOut"
    | "notAuthenticated"
    | "fail";
  const bobToken = {
    tag: LoreEventTag.AUTH_USER_TOKEN,
    data: {
      id: "user-bob",
      name: "Bob Jones",
      preferredUsername: "bob",
      expires: Date.now() + 24 * 60 * 60 * 1000,
      refreshExpires: 0,
      refreshable: false,
      sessionValid: true,
    },
  } as unknown as LoreEvent;

  const load = async ({
    forceCheckAuth,
    existing,
    currentUserOrgName = null,
    userInfo = ["alice"],
    localOnly,
    replyBeforeEvents,
  }: {
    forceCheckAuth?: boolean;
    existing?: Record<string, unknown>;
    currentUserOrgName?: string | null;
    userInfo?: UserInfoReply[];
    localOnly?: boolean;
    // The lookup's reply settles before its events land, unless the caller
    // asked to resolve on COMPLETE (as awaitLoreInvoke would honour).
    replyBeforeEvents?: boolean;
  }) => {
    const replies = [...userInfo];
    const { loreLoadRepository } = await import("./loreLoadRepository");
    const { hashRepositoryPath } =
      await import("@renderer/utils/hashRepositoryPath");

    (globalThis as { window?: unknown }).window ??= {};
    (window as { api?: unknown }).api = {
      normalizeRepositoryPath: (p: string) => Promise.resolve(p),
      loadRepository: () => Promise.resolve(true),
      getPathBasename: (p: string) => Promise.resolve(p.split("/").pop()!),
      loreCancel: vi.fn(),
    };

    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) => {
        switch (options.args.loreLibCall) {
          case "repositoryConfigGet":
            options.onEvent?.(
              configEvent("remote_url", "lores://lore.example.com")
            );
            break;
          case "authLocalUserInfo": {
            const reply = replies.length > 1 ? replies.shift()! : replies[0];
            if (reply === "fail") {
              return Promise.reject(new Error("auth read failed"));
            }
            if (reply === "notAuthenticated") {
              options.onEvent?.({
                tag: LoreEventTag.COMPLETE,
                data: { status: 16 },
              } as unknown as LoreEvent);
              break;
            }
            const emit = () => {
              if (reply === "alice") options.onEvent?.(tokenEvent);
              if (reply === "aliceShortLived") {
                options.onEvent?.(shortLivedAliceToken);
              }
              if (reply === "bob") options.onEvent?.(bobToken);
              options.onEvent?.(okComplete);
            };
            if (replyBeforeEvents && !options.resolveOnComplete) {
              setTimeout(emit, 0);
              break;
            }
            emit();
            break;
          }
          case "repositoryStatus":
            options.onEvent?.({
              tag: LoreEventTag.REPOSITORY_STATUS_REVISION,
              data: { repository: "repo-id", revisionLocal: "r1" },
            } as unknown as LoreEvent);
            break;
        }
        return Promise.resolve({ status: 0 });
      }
    );

    const list = existing ? { [hashRepositoryPath(REPO_PATH)]: existing } : {};
    return loreLoadRepository({ path: REPO_PATH, forceCheckAuth, localOnly })(
      (() => undefined) as never,
      () => ({ repositories: { list, currentUserOrgName } }) as never,
      undefined
    );
  };

  const userInfoCalls = () =>
    awaitLoreInvokeMock.mock.calls.filter(
      ([options]: [AwaitLoreInvokeOptions<unknown>]) =>
        options.args.loreLibCall === "authLocalUserInfo"
    );

  const ALICE = { id: "user-alice", name: "Alice Smith" };

  it("captures the user id and name from the forced auth check", async () => {
    const result = await load({ forceCheckAuth: true });

    expect(result.payload).toMatchObject({
      currentUser: ALICE,
      currentUserOrgName: "alice",
    });
    // The forced check's token is reused, not fetched a second time.
    expect(userInfoCalls()).toHaveLength(1);
  });

  it("[sessionValid] reuses a short-lived but valid session without a browser login", async () => {
    const result = await load({
      forceCheckAuth: true,
      userInfo: ["aliceShortLived"],
    });

    expect(result.meta.requestStatus).toBe("fulfilled");
    expect(result.payload).toMatchObject({
      currentUser: ALICE,
      currentUserOrgName: "alice",
    });
    expect(userInfoCalls()).toHaveLength(1);
    expect(
      awaitLoreInvokeMock.mock.calls.filter(
        ([options]: [AwaitLoreInvokeOptions<unknown>]) =>
          options.args.loreLibCall === "authLoginInteractive"
      )
    ).toHaveLength(0);
  });

  it("captures the user id and name on a first load", async () => {
    const result = await load({});

    expect(result.payload).toMatchObject({
      currentUser: ALICE,
      currentUserOrgName: "alice",
    });
  });

  it("resolves the user once for an entry restored without one, even with the username known", async () => {
    const result = await load({
      existing: { id: "repo-id", repositoryPath: REPO_PATH },
      currentUserOrgName: "alice",
    });

    expect(userInfoCalls()).toHaveLength(1);
    expect(result.payload).toMatchObject({ currentUser: ALICE });
  });

  it("skips the lookup when both the username and this repo's user are known", async () => {
    const result = await load({
      existing: {
        id: "repo-id",
        repositoryPath: REPO_PATH,
        currentUser: ALICE,
      },
      currentUserOrgName: "alice",
    });

    expect(userInfoCalls()).toHaveLength(0);
    expect(
      (result.payload as { currentUser?: unknown }).currentUser
    ).toBeUndefined();
  });

  const currentUserOf = (result: { payload: unknown }) =>
    (result.payload as { currentUser?: unknown }).currentUser;

  it("reports the new account when the forced check finds a different user", async () => {
    const result = await load({
      forceCheckAuth: true,
      existing: {
        id: "repo-id",
        repositoryPath: REPO_PATH,
        currentUser: ALICE,
      },
      currentUserOrgName: "alice",
      userInfo: ["bob"],
    });

    expect(currentUserOf(result)).toEqual({
      id: "user-bob",
      name: "Bob Jones",
    });
  });

  it("captures the user when the lookup's reply arrives before its token", async () => {
    const result = await load({ replyBeforeEvents: true });

    expect(currentUserOf(result)).toEqual(ALICE);
  });

  it("reports nobody when the lookup completes without a signed-in identity", async () => {
    const result = await load({ userInfo: ["signedOut"] });

    expect(result.meta.requestStatus).toBe("fulfilled");
    expect(currentUserOf(result)).toBeNull();
  });

  it("leaves the stored user alone when the lookup fails", async () => {
    const result = await load({ userInfo: ["fail"] });

    expect(result.meta.requestStatus).toBe("fulfilled");
    expect(currentUserOf(result)).toBeUndefined();
  });

  it("reports nobody for a local-only repository, without asking the auth server", async () => {
    const result = await load({
      localOnly: true,
      existing: {
        id: "repo-id",
        repositoryPath: REPO_PATH,
        currentUser: ALICE,
      },
    });

    expect(userInfoCalls()).toHaveLength(0);
    expect(currentUserOf(result)).toBeNull();
  });

  it("re-reads after a re-login and reports nobody when that read fails", async () => {
    const result = await load({
      forceCheckAuth: true,
      existing: {
        id: "repo-id",
        repositoryPath: REPO_PATH,
        currentUser: ALICE,
      },
      currentUserOrgName: "alice",
      userInfo: ["notAuthenticated", "fail"],
    });

    expect(result.meta.requestStatus).toBe("fulfilled");
    expect(userInfoCalls()).toHaveLength(2);
    expect(currentUserOf(result)).toBeNull();
  });
});

describe("active view rules", () => {
  const load = async ({
    activate,
    getActiveViewRules,
  }: {
    activate?: boolean;
    getActiveViewRules: () => Promise<unknown>;
  }) => {
    const { loreLoadRepository } = await import("./loreLoadRepository");
    const loadRepository = vi.fn(() => Promise.resolve(true));
    const readRules = vi.fn(getActiveViewRules);

    (globalThis as { window?: unknown }).window ??= {};
    (window as { api?: unknown }).api = {
      normalizeRepositoryPath: (p: string) => Promise.resolve(p),
      loadRepository,
      getActiveViewRules: readRules,
      getPathBasename: (p: string) => Promise.resolve(p.split("/").pop()!),
      loreCancel: vi.fn(),
    };

    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) => {
        if (options.args.loreLibCall === "repositoryStatus") {
          options.onEvent?.({
            tag: LoreEventTag.REPOSITORY_STATUS_REVISION,
            data: { repository: "repo-id", revisionLocal: "r1" },
          } as unknown as LoreEvent);
        }
        return Promise.resolve({ status: 0 });
      }
    );

    const result = await loreLoadRepository({
      path: REPO_PATH,
      localOnly: true,
      activate,
    })(
      (() => undefined) as never,
      () => ({ repositories: { list: {} } }) as never,
      undefined
    );
    return { result, loadRepository, readRules };
  };

  const rulesOf = (result: { payload: unknown }) =>
    (result.payload as { activeViewRules?: unknown }).activeViewRules;

  it("reads the loaded repository's view after switching main to it", async () => {
    const { result, loadRepository, readRules } = await load({
      getActiveViewRules: () =>
        Promise.resolve({
          repositoryPath: REPO_PATH,
          status: "read",
          rules: ["/Audio"],
        }),
    });

    expect(rulesOf(result)).toEqual(["/Audio"]);
    expect(loadRepository.mock.invocationCallOrder[0]).toBeLessThan(
      readRules.mock.invocationCallOrder[0]
    );
  });

  it("reports null when the repository has no view file", async () => {
    const { result } = await load({
      getActiveViewRules: () =>
        Promise.resolve({ repositoryPath: REPO_PATH, status: "absent" }),
    });

    expect(rulesOf(result)).toBeNull();
  });

  // A refused or failed read is no evidence the whole repository is in
  // view; null would say exactly that.
  it("leaves the rules unread, not null, when main couldn't read the view file", async () => {
    const { result } = await load({
      getActiveViewRules: () =>
        Promise.resolve({ repositoryPath: REPO_PATH, status: "unreadable" }),
    });

    expect(result.meta.requestStatus).toBe("fulfilled");
    expect(rulesOf(result)).toBeUndefined();
  });

  it("ignores rules main read from a different repository", async () => {
    const { result } = await load({
      getActiveViewRules: () =>
        Promise.resolve({
          repositoryPath: "/elsewhere",
          status: "read",
          rules: ["/Art"],
        }),
    });

    expect(rulesOf(result)).toBeUndefined();
  });

  it("leaves the rules unread when main has no repository loaded", async () => {
    const { result } = await load({
      getActiveViewRules: () => Promise.reject(new Error("No handler")),
    });

    expect(result.meta.requestStatus).toBe("fulfilled");
    expect(rulesOf(result)).toBeUndefined();
  });

  it("rejects a post-write refresh whose route exits during the view read", async () => {
    const { loreLoadRepository } = await import("./loreLoadRepository");
    const { markRepositoryRouteActive, markRepositoryRouteExited } =
      await import("@renderer/utils/repositoryRouteSession");

    let resolveRead!: (value: unknown) => void;
    let readStarted!: () => void;
    const readStartedPromise = new Promise<void>((r) => (readStarted = r));
    (globalThis as { window?: unknown }).window ??= {};
    (window as { api?: unknown }).api = {
      normalizeRepositoryPath: (p: string) => Promise.resolve(p),
      loadRepository: () => Promise.resolve(true),
      unloadRepository: vi.fn(() => Promise.resolve()),
      getActiveViewRules: () => {
        readStarted();
        return new Promise((r) => (resolveRead = r));
      },
      getPathBasename: (p: string) => Promise.resolve(p.split("/").pop()!),
      loreCancel: vi.fn(),
    };
    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) => {
        if (options.args.loreLibCall === "repositoryStatus") {
          options.onEvent?.({
            tag: LoreEventTag.REPOSITORY_STATUS_REVISION,
            data: { repository: "repo-id", revisionLocal: "r1" },
          } as unknown as LoreEvent);
        }
        return Promise.resolve({ status: 0 });
      }
    );
    const getState = () => ({ repositories: { list: {} } }) as never;
    const dispatch = (() => undefined) as never;

    markRepositoryRouteActive();
    const pending = loreLoadRepository({
      path: "/repoA",
      localOnly: true,
      background: true,
      statusArgs: {},
    } as never)(dispatch, getState, undefined);
    await readStartedPromise;
    markRepositoryRouteExited();
    resolveRead({ repositoryPath: "/repoA", status: "read", rules: [] });
    const action = await pending;
    markRepositoryRouteActive();

    expect(action.meta.requestStatus).toBe("rejected");
    expect(action.payload).toBe("superseded");
  });

  it("does not activate a load superseded while it waits for a write", async () => {
    const { loreLoadRepository } = await import("./loreLoadRepository");
    const { unloadWhenWritesSettle, cancelDeferredUnload } =
      await import("@renderer/utils/deferredRepositoryUnload");
    const loadRepositoryIpc = vi.fn(() => Promise.resolve(true));
    (globalThis as { window?: unknown }).window ??= {};
    (window as { api?: unknown }).api = {
      normalizeRepositoryPath: (p: string) => Promise.resolve(p),
      loadRepository: loadRepositoryIpc,
      unloadRepository: vi.fn(() => Promise.resolve()),
      getActiveViewRules: () =>
        Promise.resolve({ repositoryPath: "", status: "read", rules: [] }),
      getPathBasename: (p: string) => Promise.resolve(p.split("/").pop()!),
      loreCancel: vi.fn(),
    };
    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) => {
        if (options.args.loreLibCall === "repositoryStatus") {
          options.onEvent?.({
            tag: LoreEventTag.REPOSITORY_STATUS_REVISION,
            data: { repository: "repo-id", revisionLocal: "r1" },
          } as unknown as LoreEvent);
        }
        return Promise.resolve({ status: 0 });
      }
    );
    let busy = true;
    const listeners = new Set<() => void>();
    unloadWhenWritesSettle({
      isWriteInFlight: () => busy,
      subscribe: (l) => {
        listeners.add(l);
        return () => listeners.delete(l);
      },
      unload: vi.fn(),
    });
    const getState = () => ({ repositories: { list: {} } }) as never;
    const dispatch = (() => undefined) as never;

    const loadB = loreLoadRepository({ path: "/repoB", localOnly: true })(
      dispatch,
      getState,
      undefined
    );
    await vi.waitFor(() => expect(awaitLoreInvokeMock).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    const loadC = loreLoadRepository({ path: "/repoC", localOnly: true })(
      dispatch,
      getState,
      undefined
    );
    await new Promise((r) => setTimeout(r, 0));
    busy = false;
    listeners.forEach((l) => l());
    const [b] = await Promise.all([loadB, loadC]);
    cancelDeferredUnload();

    expect(b.meta.requestStatus).toBe("rejected");
    expect(loadRepositoryIpc).not.toHaveBeenCalledWith("/repoB");
  });

  it("rejects a startup reconciliation whose route exits during the view read", async () => {
    const { loreLoadRepository } = await import("./loreLoadRepository");
    const { markRepositoryRouteActive, markRepositoryRouteExited } =
      await import("@renderer/utils/repositoryRouteSession");

    let resolveRead!: (value: unknown) => void;
    let readStarted!: () => void;
    const readStartedPromise = new Promise<void>((r) => (readStarted = r));
    (globalThis as { window?: unknown }).window ??= {};
    (window as { api?: unknown }).api = {
      normalizeRepositoryPath: (p: string) => Promise.resolve(p),
      loadRepository: () => Promise.resolve(true),
      unloadRepository: vi.fn(() => Promise.resolve()),
      getActiveViewRules: () => {
        readStarted();
        return new Promise((r) => (resolveRead = r));
      },
      getPathBasename: (p: string) => Promise.resolve(p.split("/").pop()!),
      loreCancel: vi.fn(),
    };
    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) => {
        if (options.args.loreLibCall === "repositoryStatus") {
          options.onEvent?.({
            tag: LoreEventTag.REPOSITORY_STATUS_REVISION,
            data: { repository: "repo-id", revisionLocal: "r1" },
          } as unknown as LoreEvent);
        }
        return Promise.resolve({ status: 0 });
      }
    );
    const getState = () => ({ repositories: { list: {} } }) as never;
    const dispatch = (() => undefined) as never;

    markRepositoryRouteActive();
    const pending = loreLoadRepository({
      path: "/repoA",
      localOnly: true,
      background: true,
    } as never)(dispatch, getState, undefined);
    await readStartedPromise;
    markRepositoryRouteExited();
    resolveRead({ repositoryPath: "/repoA", status: "read", rules: [] });
    const action = await pending;
    markRepositoryRouteActive();

    expect(action.meta.requestStatus).toBe("rejected");
    expect(action.payload).toBe("superseded");
  });

  it("rejects a non-background watcher reload whose route exits during the view read", async () => {
    const { loreLoadRepository } = await import("./loreLoadRepository");
    const { markRepositoryRouteActive, markRepositoryRouteExited } =
      await import("@renderer/utils/repositoryRouteSession");

    let resolveRead!: (value: unknown) => void;
    let readStarted!: () => void;
    const readStartedPromise = new Promise<void>((r) => (readStarted = r));
    (globalThis as { window?: unknown }).window ??= {};
    (window as { api?: unknown }).api = {
      normalizeRepositoryPath: (p: string) => Promise.resolve(p),
      loadRepository: () => Promise.resolve(true),
      unloadRepository: vi.fn(() => Promise.resolve()),
      getActiveViewRules: () => {
        readStarted();
        return new Promise((r) => (resolveRead = r));
      },
      getPathBasename: (p: string) => Promise.resolve(p.split("/").pop()!),
      loreCancel: vi.fn(),
    };
    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) => {
        if (options.args.loreLibCall === "repositoryStatus") {
          options.onEvent?.({
            tag: LoreEventTag.REPOSITORY_STATUS_REVISION,
            data: { repository: "repo-id", revisionLocal: "r1" },
          } as unknown as LoreEvent);
        }
        return Promise.resolve({ status: 0 });
      }
    );
    const getState = () => ({ repositories: { list: {} } }) as never;
    const dispatch = (() => undefined) as never;

    markRepositoryRouteActive();
    const pending = loreLoadRepository({
      path: "/repoA",
      localOnly: true,
      respectRouteExit: true,
    } as never)(dispatch, getState, undefined);
    await readStartedPromise;
    markRepositoryRouteExited();
    resolveRead({ repositoryPath: "/repoA", status: "read", rules: [] });
    const action = await pending;
    markRepositoryRouteActive();

    expect(action.meta.requestStatus).toBe("rejected");
    expect(action.payload).toBe("superseded");
  });

  it("keeps the route-exit guard on the authentication retry", async () => {
    const { loreLoadRepository } = await import("./loreLoadRepository");
    const { markRepositoryRouteActive, markRepositoryRouteExited } =
      await import("@renderer/utils/repositoryRouteSession");

    let resolveRead!: (value: unknown) => void;
    const readGate = new Promise((r) => (resolveRead = r));
    (globalThis as { window?: unknown }).window ??= {};
    (window as { api?: unknown }).api = {
      normalizeRepositoryPath: (p: string) => Promise.resolve(p),
      loadRepository: () => Promise.resolve(true),
      unloadRepository: vi.fn(() => Promise.resolve()),
      getActiveViewRules: () => readGate,
      getPathBasename: (p: string) => Promise.resolve(p.split("/").pop()!),
      loreCancel: vi.fn(),
    };
    let statusCalls = 0;
    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) => {
        if (options.args.loreLibCall === "repositoryConfigGet") {
          options.onEvent?.(
            configEvent("remote_url", "lores://lore.example.com")
          );
          return Promise.resolve({ status: 0 });
        }
        if (options.args.loreLibCall === "repositoryStatus") {
          statusCalls += 1;
          if (statusCalls === 1) {
            options.onEvent?.({
              tag: LoreEventTag.LOG,
              data: {
                location: "lorecore::error",
                message: "Not authenticated",
              },
            } as unknown as LoreEvent);
          }
          options.onEvent?.({
            tag: LoreEventTag.REPOSITORY_STATUS_REVISION,
            data: { repository: "repo-id", revisionLocal: "r1" },
          } as unknown as LoreEvent);
        }
        return Promise.resolve({ status: 0 });
      }
    );
    const getState = () => ({ repositories: { list: {} } }) as never;
    const dispatch = ((action: unknown) =>
      typeof action === "function"
        ? action(dispatch, getState, undefined)
        : action) as never;

    markRepositoryRouteActive();
    const pending = loreLoadRepository({
      path: "/repoA",
      respectRouteExit: true,
    } as never)(dispatch, getState, undefined);
    await vi.waitFor(() => expect(statusCalls).toBeGreaterThanOrEqual(2));
    markRepositoryRouteExited();
    resolveRead({ repositoryPath: "/repoA", status: "read", rules: [] });
    const action = await pending.catch((e: unknown) => e);
    markRepositoryRouteActive();

    const rejected = action as {
      meta: { requestStatus: string };
      payload: unknown;
    };
    expect(rejected.meta.requestStatus).toBe("rejected");
    expect(rejected.payload).toBe("superseded");
  });

  // A newer load can start while this one waits on the view read; the stale
  // result must not become the active repository.
  it("rejects as superseded when a newer load starts during the view read", async () => {
    const { loreLoadRepository } = await import("./loreLoadRepository");
    const { default: reducer, initialState } =
      await import("../slices/repositoriesSlice");

    let resolveFirstRead!: (value: unknown) => void;
    let firstReadStarted!: () => void;
    const firstReadStartedPromise = new Promise<void>((resolve) => {
      firstReadStarted = resolve;
    });
    const getActiveViewRules = vi
      .fn()
      .mockImplementationOnce(() => {
        firstReadStarted();
        return new Promise((resolve) => (resolveFirstRead = resolve));
      })
      .mockImplementation(() => new Promise(() => {}));

    (globalThis as { window?: unknown }).window ??= {};
    (window as { api?: unknown }).api = {
      normalizeRepositoryPath: (p: string) => Promise.resolve(p),
      loadRepository: () => Promise.resolve(true),
      getActiveViewRules,
      getPathBasename: (p: string) => Promise.resolve(p.split("/").pop()!),
      loreCancel: vi.fn(),
    };
    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) => {
        if (options.args.loreLibCall === "repositoryStatus") {
          options.onEvent?.({
            tag: LoreEventTag.REPOSITORY_STATUS_REVISION,
            data: { repository: "repo-id", revisionLocal: "r1" },
          } as unknown as LoreEvent);
        }
        return Promise.resolve({ status: 0 });
      }
    );
    const getState = () => ({ repositories: { list: {} } }) as never;
    const dispatch = (() => undefined) as never;

    const first = loreLoadRepository({ path: "/repoA", localOnly: true })(
      dispatch,
      getState,
      undefined
    );
    await firstReadStartedPromise;
    // Starting the second load is what moves the latest-request cursor.
    void loreLoadRepository({ path: "/repoB", localOnly: true })(
      dispatch,
      getState,
      undefined
    );
    resolveFirstRead({
      repositoryPath: "/repoA",
      status: "read",
      rules: ["/Audio"],
    });
    const action = await first;

    expect(action.meta.requestStatus).toBe("rejected");
    expect(action.payload).toBe("superseded");
    expect(reducer(initialState, action).lastLoadedRepositoryHash).toBe(
      initialState.lastLoadedRepositoryHash
    );
  });

  it("does not read the view on a non-activating load, which leaves main on another repository", async () => {
    const { result, readRules } = await load({
      activate: false,
      getActiveViewRules: () =>
        Promise.resolve({
          repositoryPath: REPO_PATH,
          status: "read",
          rules: ["/Audio"],
        }),
    });

    expect(readRules).not.toHaveBeenCalled();
    expect(rulesOf(result)).toBeUndefined();
  });
});

describe("VFS type", () => {
  const load = async ({
    activate,
    getRepositoryVfsType,
  }: {
    activate?: boolean;
    getRepositoryVfsType: () => Promise<unknown>;
  }) => {
    const { loreLoadRepository } = await import("./loreLoadRepository");
    const readVfsType = vi.fn(getRepositoryVfsType);
    const dispatch = vi.fn();

    (globalThis as { window?: unknown }).window ??= {};
    (window as { api?: unknown }).api = {
      normalizeRepositoryPath: (p: string) => Promise.resolve(p),
      loadRepository: () => Promise.resolve(true),
      getActiveViewRules: () => Promise.resolve({ repositoryPath: "" }),
      getRepositoryVfsType: readVfsType,
      getPathBasename: (p: string) => Promise.resolve(p.split("/").pop()!),
      loreCancel: vi.fn(),
    };

    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) => {
        if (options.args.loreLibCall === "repositoryStatus") {
          options.onEvent?.({
            tag: LoreEventTag.REPOSITORY_STATUS_REVISION,
            data: { repository: "repo-id", revisionLocal: "r1" },
          } as unknown as LoreEvent);
        }
        return Promise.resolve({ status: 0 });
      }
    );

    await loreLoadRepository({ path: REPO_PATH, localOnly: true, activate })(
      dispatch as never,
      () => ({ repositories: { list: {} } }) as never,
      undefined
    );
    // The background read is a microtask chain; one macrotask drains it.
    await new Promise((resolve) => setTimeout(resolve, 0));
    const vfsDispatches = dispatch.mock.calls
      .map(([action]) => action as { type?: string; payload?: unknown })
      .filter((action) => action?.type === setRepositoryVfsType.type);
    return { readVfsType, vfsDispatches };
  };

  it("stores main's answer for the loaded repository after the load", async () => {
    const { vfsDispatches } = await load({
      getRepositoryVfsType: () =>
        Promise.resolve({
          repositoryPath: REPO_PATH,
          vfsType: LoreRepositoryInstanceVfs.SWFS,
        }),
    });

    expect(vfsDispatches).toEqual([
      setRepositoryVfsType({
        repositoryPath: REPO_PATH,
        vfsType: LoreRepositoryInstanceVfs.SWFS,
      }),
    ]);
  });

  it("ignores an answer for another repository", async () => {
    const { vfsDispatches } = await load({
      getRepositoryVfsType: () =>
        Promise.resolve({
          repositoryPath: "/another/repository",
          vfsType: LoreRepositoryInstanceVfs.FUSE,
        }),
    });

    expect(vfsDispatches).toEqual([]);
  });

  it("does not ask for a load that does not activate the repository", async () => {
    const { readVfsType } = await load({
      activate: false,
      getRepositoryVfsType: () =>
        Promise.resolve({
          repositoryPath: REPO_PATH,
          vfsType: LoreRepositoryInstanceVfs.SWFS,
        }),
    });

    expect(readVfsType).not.toHaveBeenCalled();
  });
});

// The file tree's cloud badge on a virtual clone reads this.
describe("isVirtualized", () => {
  const load = async ({
    activate,
    getRepositoryPath,
  }: {
    activate?: boolean;
    getRepositoryPath?: () => Promise<unknown>;
  }) => {
    const { loreLoadRepository } = await import("./loreLoadRepository");

    (globalThis as { window?: unknown }).window ??= {};
    (window as { api?: unknown }).api = {
      normalizeRepositoryPath: (p: string) => Promise.resolve(p),
      loadRepository: () => Promise.resolve(true),
      getActiveViewRules: () => Promise.resolve({ status: "absent" }),
      getRepositoryPath,
      getPathBasename: (p: string) => Promise.resolve(p.split("/").pop()!),
      loreCancel: vi.fn(),
    };

    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) => {
        if (options.args.loreLibCall === "repositoryStatus") {
          options.onEvent?.({
            tag: LoreEventTag.REPOSITORY_STATUS_REVISION,
            data: { repository: "repo-id", revisionLocal: "r1" },
          } as unknown as LoreEvent);
        }
        return Promise.resolve({ status: 0 });
      }
    );

    return loreLoadRepository({ path: REPO_PATH, localOnly: true, activate })(
      (() => undefined) as never,
      () => ({ repositories: { list: {} } }) as never,
      undefined
    );
  };

  it("reads main's isVirtualized on an activating load", async () => {
    const result = await load({
      getRepositoryPath: () =>
        Promise.resolve({
          path: REPO_PATH,
          isValidRepositoryPath: true,
          isVirtualized: true,
        }),
    });

    expect((result.payload as { isVirtualized?: boolean }).isVirtualized).toBe(
      true
    );
  });

  it("leaves it unread (not false) when main has no getRepositoryPath handler", async () => {
    const result = await load({ getRepositoryPath: undefined });

    expect(result.meta.requestStatus).toBe("fulfilled");
    expect(
      (result.payload as { isVirtualized?: boolean }).isVirtualized
    ).toBeUndefined();
  });

  it("skips the read on a non-activating (import) load", async () => {
    const getRepositoryPath = vi.fn(() =>
      Promise.resolve({ isValidRepositoryPath: true, isVirtualized: true })
    );
    const result = await load({ activate: false, getRepositoryPath });

    expect(getRepositoryPath).not.toHaveBeenCalled();
    expect(
      (result.payload as { isVirtualized?: boolean }).isVirtualized
    ).toBeUndefined();
  });
});

// The hardcoded "main" default-branch assumption.
describe("defaultBranch / defaultBranchName", () => {
  const repositoryDataEvent = (
    defaultBranch: string,
    defaultBranchName: string
  ) =>
    ({
      tag: LoreEventTag.REPOSITORY_DATA,
      data: {
        remoteUrl: "lore.example.com",
        name: "repo",
        creator: "alice",
        defaultBranch,
        defaultBranchName,
      },
    }) as unknown as LoreEvent;

  const load = async ({
    existing,
    localOnly,
  }: {
    existing?: Record<string, unknown>;
    localOnly?: boolean;
  }) => {
    const { loreLoadRepository } = await import("./loreLoadRepository");
    const { hashRepositoryPath } =
      await import("@renderer/utils/hashRepositoryPath");

    (globalThis as { window?: unknown }).window ??= {};
    (window as { api?: unknown }).api = {
      normalizeRepositoryPath: (p: string) => Promise.resolve(p),
      loadRepository: () => Promise.resolve(true),
      getPathBasename: (p: string) => Promise.resolve(p.split("/").pop()!),
      loreCancel: vi.fn(),
    };

    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) => {
        switch (options.args.loreLibCall) {
          case "repositoryConfigGet":
            options.onEvent?.(
              configEvent("remote_url", "lores://lore.example.com")
            );
            break;
          case "repositoryInfo":
            options.onEvent?.(repositoryDataEvent("branch-id-trunk", "trunk"));
            break;
          case "repositoryStatus":
            options.onEvent?.({
              tag: LoreEventTag.REPOSITORY_STATUS_REVISION,
              data: { repository: "repo-id", revisionLocal: "r1" },
            } as unknown as LoreEvent);
            break;
        }
        return Promise.resolve({ status: 0 });
      }
    );

    const list = existing ? { [hashRepositoryPath(REPO_PATH)]: existing } : {};
    return loreLoadRepository({ path: REPO_PATH, localOnly })(
      (() => undefined) as never,
      () => ({ repositories: { list } }) as never,
      undefined
    );
  };

  it.each([null, "lores://old.example.com"])(
    "refreshes metadata after migration from %s",
    async (serverUrl) => {
      const result = await load({
        existing: {
          id: "repo-id",
          repositoryPath: REPO_PATH,
          isLocalOnly: !serverUrl,
          isAuthless: true,
          serverUrl,
          defaultBranchName: "main",
          currentUser: { id: "old", name: "Old" },
        },
      });
      expect(result.payload).toMatchObject({
        serverUrl: "lores://lore.example.com",
        isLocalOnly: false,
        isAuthless: false,
        currentUser: null,
        defaultBranchName: "trunk",
      });
    }
  );

  it("reads the real default branch from REPOSITORY_DATA on first load", async () => {
    const result = await load({});

    expect(result.payload).toMatchObject({
      defaultBranch: "branch-id-trunk",
      defaultBranchName: "trunk",
    });
  });

  it("carries the previous value forward for a repo already known, without re-fetching", async () => {
    const result = await load({
      existing: {
        id: "repo-id",
        repositoryPath: REPO_PATH,
        defaultBranch: "branch-id-trunk",
        defaultBranchName: "trunk",
      },
    });

    expect(
      awaitLoreInvokeMock.mock.calls.some(
        ([options]: [AwaitLoreInvokeOptions<unknown>]) =>
          options.args.loreLibCall === "repositoryInfo"
      )
    ).toBe(false);
    expect(result.payload).toMatchObject({
      defaultBranch: "branch-id-trunk",
      defaultBranchName: "trunk",
    });
  });

  it("retries a repo already known that never resolved a default branch (pre-fix entry or a failed first read)", async () => {
    const result = await load({
      existing: { id: "repo-id", repositoryPath: REPO_PATH },
    });

    expect(
      awaitLoreInvokeMock.mock.calls.some(
        ([options]: [AwaitLoreInvokeOptions<unknown>]) =>
          options.args.loreLibCall === "repositoryInfo"
      )
    ).toBe(true);
    expect(result.payload).toMatchObject({
      defaultBranch: "branch-id-trunk",
      defaultBranchName: "trunk",
    });
  });

  it("falls back to main for a local-only repo, without calling repositoryInfo", async () => {
    const result = await load({ localOnly: true });

    expect(
      awaitLoreInvokeMock.mock.calls.some(
        ([options]: [AwaitLoreInvokeOptions<unknown>]) =>
          options.args.loreLibCall === "repositoryInfo"
      )
    ).toBe(false);
    expect(result.payload).toMatchObject({
      defaultBranch: undefined,
      defaultBranchName: "main",
    });
  });

  it("keeps a local-only repo's previously known value instead of re-guessing main", async () => {
    const result = await load({
      localOnly: true,
      existing: {
        id: "repo-id",
        repositoryPath: REPO_PATH,
        defaultBranchName: "main",
      },
    });

    expect(result.payload).toMatchObject({ defaultBranchName: "main" });
  });
});

describe("secondary reads overlap the status read", () => {
  const setup = async (releaseStatus: Promise<void>) => {
    const { loreLoadRepository } = await import("./loreLoadRepository");

    (globalThis as { window?: unknown }).window ??= {};
    (window as { api?: unknown }).api = {
      normalizeRepositoryPath: (p: string) => Promise.resolve(p),
      loadRepository: () => Promise.resolve(true),
      getPathBasename: (p: string) => Promise.resolve(p.split("/").pop()!),
      loreCancel: vi.fn(),
    };

    const calls: string[] = [];
    awaitLoreInvokeMock.mockImplementation(
      async (options: AwaitLoreInvokeOptions<unknown>) => {
        const call = options.args.loreLibCall as string;
        calls.push(call);
        if (call === "repositoryConfigGet") {
          options.onEvent?.(
            configEvent("remote_url", "lores://localhost:41337")
          );
        }
        if (call === "repositoryStatus") {
          await releaseStatus;
          options.onEvent?.({
            tag: LoreEventTag.REPOSITORY_STATUS_REVISION,
            data: { repository: "repo-id", revisionLocal: "r1" },
          } as unknown as LoreEvent);
        }
        return { status: 0 };
      }
    );

    const getState = () => ({ repositories: { list: {} } }) as never;
    const dispatch = (() => undefined) as never;
    const run = (forceCheckAuth: boolean) =>
      loreLoadRepository({ path: REPO_PATH, forceCheckAuth })(
        dispatch,
        getState,
        undefined
      );
    return { calls, run };
  };

  it("starts repositoryInfo while status is pending once auth has been checked", async () => {
    let release!: () => void;
    const { calls, run } = await setup(new Promise((r) => (release = r)));

    const pending = run(true);
    await vi.waitFor(() => expect(calls).toContain("repositoryStatus"));
    await vi.waitFor(() => expect(calls).toContain("repositoryInfo"));
    expect(calls.indexOf("authLocalUserInfo")).toBeLessThan(
      calls.indexOf("repositoryInfo")
    );

    release();
    expect((await pending).meta.requestStatus).toBe("fulfilled");
  });

  it("holds repositoryInfo until status resolves when auth was not checked", async () => {
    let release!: () => void;
    const { calls, run } = await setup(new Promise((r) => (release = r)));

    const pending = run(false);
    await vi.waitFor(() => expect(calls).toContain("repositoryStatus"));
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).not.toContain("repositoryInfo");

    release();
    await pending;
    expect(calls).toContain("repositoryInfo");
  });
});

describe("noBlock status reads", () => {
  const setup = async (releaseStatus: Promise<void>) => {
    const { loreLoadRepository } = await import("./loreLoadRepository");

    (globalThis as { window?: unknown }).window ??= {};
    (window as { api?: unknown }).api = {
      normalizeRepositoryPath: (p: string) => Promise.resolve(p),
      loadRepository: () => Promise.resolve(true),
      getPathBasename: (p: string) => Promise.resolve(p.split("/").pop()!),
      loreCancel: vi.fn(),
    };

    const statusCalls: AwaitLoreInvokeOptions<unknown>[] = [];
    awaitLoreInvokeMock.mockImplementation(
      async (options: AwaitLoreInvokeOptions<unknown>) => {
        if (options.args.loreLibCall === "repositoryStatus") {
          statusCalls.push(options);
          await releaseStatus;
          options.onEvent?.({
            tag: LoreEventTag.REPOSITORY_STATUS_REVISION,
            data: { repository: "repo-id", revisionLocal: "r1" },
          } as unknown as LoreEvent);
        }
        return { status: 0 };
      }
    );

    const getState = () => ({ repositories: { list: {} } }) as never;
    const dispatch = (() => undefined) as never;
    const run = (path: string, noBlock?: boolean, localStatus?: boolean) =>
      loreLoadRepository({
        path,
        localOnly: true,
        activate: false,
        background: true,
        statusArgs: { staged: true, checkDirty: true },
        noBlock,
        localStatus,
      })(dispatch, getState, undefined);
    return { statusCalls, run };
  };

  it("asks the SDK not to wait only when noBlock is set", async () => {
    const { statusCalls, run } = await setup(Promise.resolve());

    await run("/repoNoBlockA", true);
    await run("/repoNoBlockB");

    expect(statusCalls[0].args.loreGlobalArgs).toEqual({ noBlock: true });
    expect(statusCalls[1].args.loreGlobalArgs).toBeUndefined();
  });

  it("does not join a noBlock read onto a blocking one with the same args", async () => {
    let release!: () => void;
    const { statusCalls, run } = await setup(new Promise((r) => (release = r)));

    const blocking = run("/repoNoBlockJoin");
    await vi.waitFor(() => expect(statusCalls).toHaveLength(1));
    const refusable = run("/repoNoBlockJoin", true);
    await vi.waitFor(() => expect(statusCalls).toHaveLength(2));

    release();
    await Promise.all([blocking, refusable]);
    expect(statusCalls.map((c) => c.args.loreGlobalArgs)).toEqual([
      undefined,
      { noBlock: true },
    ]);
  });

  it("cancels superseded status reads only for a blocking activating load", async () => {
    const { loreLoadRepository } = await import("./loreLoadRepository");
    await setup(Promise.resolve());
    const activating = (path: string, noBlock?: boolean) =>
      loreLoadRepository({ path, localOnly: true, noBlock })(
        (() => undefined) as never,
        () => ({ repositories: { list: {} } }) as never,
        undefined
      );

    await activating("/repoNoBlockActivating", true);
    expect(cancelSupersededStatusReadsMock).not.toHaveBeenCalled();

    await activating("/repoBlockingActivating");
    expect(cancelSupersededStatusReadsMock).toHaveBeenCalledTimes(1);
  });

  it("does not load the repository in main once aborted", async () => {
    const { loreLoadRepository } = await import("./loreLoadRepository");
    let release!: () => void;
    const { statusCalls } = await setup(new Promise((r) => (release = r)));
    const loadInMain = vi.fn(() => Promise.resolve(true));
    (window.api as { loadRepository: unknown }).loadRepository = loadInMain;

    const run = loreLoadRepository({
      path: "/repoAbortedRefresh",
      localOnly: true,
      background: true,
      noBlock: true,
    })(
      (() => undefined) as never,
      () => ({ repositories: { list: {} } }) as never,
      undefined
    );
    await vi.waitFor(() => expect(statusCalls).toHaveLength(1));
    run.abort();
    release();
    const result = await run;
    // RTK settles an aborted thunk at once; its body keeps running.
    await new Promise((r) => setTimeout(r, 20));

    expect(result.meta.requestStatus).toBe("rejected");
    expect(loadInMain).not.toHaveBeenCalled();
  });

  it("reads status from local data only when localStatus is set", async () => {
    const { statusCalls, run } = await setup(Promise.resolve());

    await run("/repoLocalA", false, true);
    await run("/repoLocalB", true, true);
    await run("/repoLocalC");

    expect(statusCalls.map((c) => c.args.loreGlobalArgs)).toEqual([
      { local: true },
      { noBlock: true, local: true },
      undefined,
    ]);
  });

  it("does not join a remote status read onto a local one with the same args", async () => {
    let release!: () => void;
    const { statusCalls, run } = await setup(new Promise((r) => (release = r)));

    const local = run("/repoLocalJoin", false, true);
    await vi.waitFor(() => expect(statusCalls).toHaveLength(1));
    const remote = run("/repoLocalJoin");
    await vi.waitFor(() => expect(statusCalls).toHaveLength(2));

    release();
    await Promise.all([local, remote]);
    expect(statusCalls.map((c) => c.args.loreGlobalArgs?.local)).toEqual([
      true,
      undefined,
    ]);
  });

  it("reads locally even while a remote read of the same args is in flight", async () => {
    let release!: () => void;
    const { statusCalls, run } = await setup(new Promise((r) => (release = r)));

    const remote = run("/repoRemoteFirst");
    await vi.waitFor(() => expect(statusCalls).toHaveLength(1));
    const local = run("/repoRemoteFirst", false, true);
    await vi.waitFor(() => expect(statusCalls).toHaveLength(2));

    release();
    await Promise.all([remote, local]);
    expect(statusCalls.map((c) => c.args.loreGlobalArgs)).toEqual([
      undefined,
      { local: true },
    ]);
  });

  it("spares only its own local status run when an activating local load cancels superseded reads", async () => {
    const { loreLoadRepository } = await import("./loreLoadRepository");
    const { repositoryStatusKey } =
      await import("@renderer/utils/repositoryStatusKey");
    await setup(Promise.resolve());
    const statusArgs = { staged: true, checkDirty: true };

    await loreLoadRepository({
      path: "/repoActivatingLocal",
      localOnly: true,
      statusArgs,
      localStatus: true,
    })(
      (() => undefined) as never,
      () => ({ repositories: { list: {} } }) as never,
      undefined
    );

    expect(cancelSupersededStatusReadsMock).toHaveBeenCalledWith(
      "/repoActivatingLocal",
      `${repositoryStatusKey("/repoActivatingLocal", statusArgs)}:local`
    );
  });

  it("still joins noBlock reads with the same args onto one invoke", async () => {
    let release!: () => void;
    const { statusCalls, run } = await setup(new Promise((r) => (release = r)));

    const first = run("/repoNoBlockShare", true);
    await vi.waitFor(() => expect(statusCalls).toHaveLength(1));
    const second = run("/repoNoBlockShare", true);
    await new Promise((r) => setTimeout(r, 20));

    release();
    await Promise.all([first, second]);
    expect(statusCalls).toHaveLength(1);
  });

  // Fills the repository's foreground slots so its status reads stay queued.
  const holdScope = async (scope: string) => {
    const { enqueueLoreCall, MAX_CONCURRENT_PER_SCOPE } =
      await import("@renderer/utils/loreQueue");
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const blockers = Array.from({ length: MAX_CONCURRENT_PER_SCOPE }, (_, i) =>
      enqueueLoreCall(`f8-hold:${scope}:${i}`, () => held, { scope })
    );
    return async () => {
      release();
      await Promise.all(blockers);
    };
  };

  it("f8: drops a queued status read when its load is aborted", async () => {
    const { loreLoadRepository } = await import("./loreLoadRepository");
    const { statusCalls } = await setup(Promise.resolve());
    const loadInMain = vi.fn(() => Promise.resolve(true));
    (window.api as { loadRepository: unknown }).loadRepository = loadInMain;
    const releaseScope = await holdScope("/repoF8Queued");

    const run = loreLoadRepository({
      path: "/repoF8Queued",
      localOnly: true,
      background: true,
      noBlock: true,
    })(
      (() => undefined) as never,
      () => ({ repositories: { list: {} } }) as never,
      undefined
    );
    await new Promise((r) => setTimeout(r, 20));
    run.abort();
    await releaseScope();
    const result = await run;
    await new Promise((r) => setTimeout(r, 20));

    expect(result.meta.requestStatus).toBe("rejected");
    expect(statusCalls).toHaveLength(0);
    expect(loadInMain).not.toHaveBeenCalled();
  });

  it("f8: aborting one queued status read leaves a same-key read to resolve", async () => {
    const { statusCalls, run } = await setup(Promise.resolve());
    const releaseScope = await holdScope("/repoF8Shared");

    const aborted = run("/repoF8Shared", true);
    const kept = run("/repoF8Shared", true);
    await new Promise((r) => setTimeout(r, 20));
    aborted.abort();
    await releaseScope();
    const [abortedResult, keptResult] = await Promise.all([aborted, kept]);

    expect(abortedResult.meta.requestStatus).toBe("rejected");
    expect(keptResult.meta.requestStatus).toBe("fulfilled");
    expect(statusCalls).toHaveLength(1);
  });
});

describe("repository saved state", () => {
  const loadLocalOnly = async (activate?: boolean) => {
    const { loreLoadRepository } = await import("./loreLoadRepository");
    const calls: string[] = [];
    adoptRepositoryScopedStateMock.mockReset();
    adoptRepositoryScopedStateMock.mockImplementation(() =>
      calls.push("adopt")
    );
    (globalThis as { window?: unknown }).window ??= {};
    (window as { api?: unknown }).api = {
      normalizeRepositoryPath: (p: string) => Promise.resolve(p),
      loadRepository: () => {
        calls.push("loadRepository");
        return Promise.resolve(true);
      },
      getPathBasename: (p: string) => Promise.resolve(p.split("/").pop()!),
      loreCancel: vi.fn(),
    };
    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) => {
        if (options.args.loreLibCall === "repositoryStatus") {
          options.onEvent?.({
            tag: LoreEventTag.REPOSITORY_STATUS_REVISION,
            data: { repository: "repo-id", revisionLocal: "r1" },
          } as unknown as LoreEvent);
        }
        return Promise.resolve({ status: 0 });
      }
    );
    const dispatch = vi.fn();
    await loreLoadRepository({
      path: "/repoSaved",
      localOnly: true,
      activate,
    })(
      dispatch as never,
      (() => ({ repositories: { list: {} } })) as never,
      undefined
    );
    return { calls, dispatch };
  };

  it("restores the repository's saved state right after main loads it", async () => {
    const { calls, dispatch } = await loadLocalOnly();

    expect(calls).toEqual(["loadRepository", "adopt"]);
    expect(adoptRepositoryScopedStateMock).toHaveBeenCalledWith(dispatch);
  });

  it("restores nothing for a load that does not activate the repository", async () => {
    const { calls } = await loadLocalOnly(false);

    expect(calls).toEqual([]);
  });
});

describe("repositoryLoadReadsDone", () => {
  const READS_DONE = "repository/loadReadsDone";
  const statusRevisionEvent = {
    tag: LoreEventTag.REPOSITORY_STATUS_REVISION,
    data: { repository: "repo-id", revisionLocal: "r1" },
  } as unknown as LoreEvent;
  const conflictFileEvent = {
    tag: LoreEventTag.REPOSITORY_STATUS_FILE,
    data: { path: "a.txt", flagConflict: true },
  } as unknown as LoreEvent;

  const setup = (statusEvents: LoreEvent[] = []) => {
    const calls: string[] = [];
    (globalThis as { window?: unknown }).window ??= {};
    (window as { api?: unknown }).api = {
      normalizeRepositoryPath: (p: string) => Promise.resolve(p),
      loadRepository: () => {
        calls.push("loadRepository");
        return Promise.resolve(true);
      },
      getPathBasename: (p: string) => Promise.resolve(p.split("/").pop()!),
      loreCancel: vi.fn(),
    };
    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) => {
        if (options.args.loreLibCall === "repositoryStatus") {
          calls.push("repositoryStatus");
          options.onEvent?.(statusRevisionEvent);
          statusEvents.forEach((event) => options.onEvent?.(event));
        }
        return Promise.resolve({ status: 0 });
      }
    );
    const dispatch = vi.fn((action: { type: string }) => {
      calls.push(action.type);
      return action;
    });
    return { calls, dispatch };
  };
  const getState = () => ({ repositories: { list: {} } }) as never;
  const readsDoneOf = (dispatch: ReturnType<typeof vi.fn>) =>
    dispatch.mock.calls
      .map(([action]) => action as { type: string; payload: unknown })
      .filter((action) => action.type === READS_DONE);

  it("[open-scan] is dispatched after the status read, before main loads the repository and before fulfilled", async () => {
    const { loreLoadRepository } = await import("./loreLoadRepository");
    const { calls, dispatch } = setup();

    const result = await loreLoadRepository({
      path: REPO_PATH,
      localOnly: true,
    })(dispatch as never, getState, undefined);

    expect(calls.filter((c) => c !== "lore/loadRepository/pending")).toEqual([
      "repositoryStatus",
      READS_DONE,
      "loadRepository",
      "lore/loadRepository/fulfilled",
    ]);
    expect(readsDoneOf(dispatch)).toEqual([
      {
        type: READS_DONE,
        payload: {
          requestId: result.meta.requestId,
          repositoryPath: REPO_PATH,
          repositoryId: "repo-id",
          hasConflict: false,
        },
      },
    ]);
  });

  it("[open-scan] reports a conflict from the load's status read", async () => {
    const { loreLoadRepository } = await import("./loreLoadRepository");
    const { dispatch } = setup([conflictFileEvent]);

    await loreLoadRepository({ path: REPO_PATH, localOnly: true })(
      dispatch as never,
      getState,
      undefined
    );

    expect(readsDoneOf(dispatch)[0].payload).toMatchObject({
      hasConflict: true,
    });
  });

  it("[open-scan] is not dispatched for a refresh load", async () => {
    const { loreLoadRepository } = await import("./loreLoadRepository");
    const { dispatch } = setup();

    await loreLoadRepository({
      path: REPO_PATH,
      localOnly: true,
      statusArgs: { staged: true, checkDirty: true },
    })(dispatch as never, getState, undefined);

    expect(readsDoneOf(dispatch)).toEqual([]);
  });

  it("[open-scan] is not dispatched for a non-activating load", async () => {
    const { loreLoadRepository } = await import("./loreLoadRepository");
    const { dispatch } = setup();

    await loreLoadRepository({
      path: REPO_PATH,
      localOnly: true,
      activate: false,
    })(dispatch as never, getState, undefined);

    expect(readsDoneOf(dispatch)).toEqual([]);
  });

  it("[open-scan] is not dispatched for a load superseded during its status read", async () => {
    const { loreLoadRepository } = await import("./loreLoadRepository");
    const { dispatch } = setup();
    let releaseFirst!: () => void;
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let statusCalls = 0;
    awaitLoreInvokeMock.mockImplementation(
      async (options: AwaitLoreInvokeOptions<unknown>) => {
        if (options.args.loreLibCall === "repositoryStatus") {
          statusCalls += 1;
          if (statusCalls === 1) await firstHeld;
          options.onEvent?.(statusRevisionEvent);
        }
        return { status: 0 };
      }
    );

    const first = loreLoadRepository({ path: "/repoA", localOnly: true })(
      dispatch as never,
      getState,
      undefined
    );
    await vi.waitFor(() => expect(statusCalls).toBe(1));
    const second = await loreLoadRepository({
      path: "/repoB",
      localOnly: true,
    })(dispatch as never, getState, undefined);
    releaseFirst();
    const firstResult = await first;

    expect(firstResult.payload).toBe("superseded");
    expect(readsDoneOf(dispatch)).toEqual([
      expect.objectContaining({
        payload: expect.objectContaining({
          requestId: second.meta.requestId,
          repositoryPath: "/repoB",
        }),
      }),
    ]);
  });

  it("[open-scan] is dispatched once for a load that reauthenticates, with the parent's request id", async () => {
    const { loreLoadRepository } = await import("./loreLoadRepository");
    (globalThis as { window?: unknown }).window ??= {};
    (window as { api?: unknown }).api = {
      normalizeRepositoryPath: (p: string) => Promise.resolve(p),
      loadRepository: () => Promise.resolve(true),
      getPathBasename: (p: string) => Promise.resolve(p.split("/").pop()!),
      loreCancel: vi.fn(),
    };
    let loggedIn = false;
    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) => {
        switch (options.args.loreLibCall) {
          case "repositoryConfigGet":
            options.onEvent?.(
              configEvent("remote_url", "lores://lore.example.com")
            );
            return Promise.resolve({ status: 0 });
          case "authLocalUserInfo":
            options.onEvent?.({
              tag: LoreEventTag.COMPLETE,
              data: { status: 16 },
            } as unknown as LoreEvent);
            return Promise.reject(new Error("Not authenticated"));
          case "authLoginInteractive":
            loggedIn = true;
            return Promise.resolve({ status: 0 });
          case "repositoryStatus":
            if (!loggedIn) {
              options.onEvent?.({
                tag: LoreEventTag.REPOSITORY_STATUS_REVISION,
                data: {
                  repository: "repo-id",
                  revisionLocal: "r1",
                  remoteUnauthenticated: true,
                },
              } as unknown as LoreEvent);
              return Promise.resolve({ status: 0 });
            }
            options.onEvent?.(statusRevisionEvent);
            return Promise.resolve({ status: 0 });
          default:
            return Promise.resolve({ status: 0 });
        }
      }
    );
    const actions: { type: string; payload?: unknown }[] = [];
    const dispatch = ((action: unknown) => {
      if (typeof action === "function") {
        return action(dispatch, getState, undefined);
      }
      actions.push(action as { type: string });
      return action;
    }) as never;

    const result = await loreLoadRepository({ path: REPO_PATH })(
      dispatch,
      getState,
      undefined
    );

    expect(result.meta.requestStatus).toBe("fulfilled");
    const readsDone = actions.filter((a) => a.type === READS_DONE);
    expect(readsDone).toHaveLength(1);
    expect(readsDone[0].payload).toMatchObject({
      requestId: result.meta.requestId,
    });
  });

  it("[open-scan] the Custom view pill shows straight after a view-filtered fresh open, before any scan", async () => {
    const { loreLoadRepository } = await import("./loreLoadRepository");
    const { default: reducer, initialState } =
      await import("../slices/repositoriesSlice");
    const { lastLoadedRepositoryHasActiveViewSelector } =
      await import("../selectors/lastLoadedRepositorySelector");
    const { dispatch } = setup();
    (
      window as unknown as { api: Record<string, unknown> }
    ).api.getActiveViewRules = () =>
      Promise.resolve({
        repositoryPath: REPO_PATH,
        status: "read",
        rules: ["/Audio/"],
      });

    const result = await loreLoadRepository({
      path: REPO_PATH,
      localOnly: true,
    })(dispatch as never, getState, undefined);
    const repositories = reducer(initialState, result as never);

    expect(result.meta.requestStatus).toBe("fulfilled");
    expect(Object.values(repositories.list)[0].scanState).toBeUndefined();
    expect(
      lastLoadedRepositoryHasActiveViewSelector({ repositories } as never)
    ).toBe(true);
  });
});

describe("repository with no remote configured", () => {
  // Own path: loads of REPO_PATH elsewhere populate the session remote cache.
  const OFFLINE_REPO_PATH = "/offline-repo";
  const load = async (configError?: Error, persisted?: object) => {
    const { loreLoadRepository } = await import("./loreLoadRepository");
    const { hashRepositoryPath } =
      await import("@renderer/utils/hashRepositoryPath");
    (globalThis as { window?: unknown }).window ??= {};
    (window as { api?: unknown }).api = {
      normalizeRepositoryPath: (p: string) => Promise.resolve(p),
      loadRepository: () => Promise.resolve(true),
      getPathBasename: (p: string) => Promise.resolve(p.split("/").pop()!),
      loreCancel: vi.fn(),
    };
    awaitLoreInvokeMock.mockImplementation(
      (options: AwaitLoreInvokeOptions<unknown>) => {
        const call = options.args.loreLibCall;
        if (call === "repositoryConfigGet" && configError) {
          return Promise.reject(configError);
        }
        if (call === "authLocalUserInfo" || call === "authLoginInteractive") {
          return Promise.reject(new Error("No remote configured"));
        }
        if (call === "repositoryStatus") {
          options.onEvent?.({
            tag: LoreEventTag.REPOSITORY_STATUS_REVISION,
            data: { repository: "repo-id", revisionLocal: "r1" },
          } as unknown as LoreEvent);
        }
        return Promise.resolve({ status: 0 });
      }
    );
    const result = await loreLoadRepository({
      path: OFFLINE_REPO_PATH,
      forceCheckAuth: true,
    })(
      (() => undefined) as never,
      () =>
        ({
          repositories: {
            list: persisted
              ? { [hashRepositoryPath(OFFLINE_REPO_PATH)]: persisted }
              : {},
          },
        }) as never,
      undefined
    );
    const calls = awaitLoreInvokeMock.mock.calls.map(
      ([options]: [AwaitLoreInvokeOptions<unknown>]) => options.args.loreLibCall
    );
    return { result, calls };
  };

  it.each([
    ["an empty remote_url", undefined],
    ["a no-remote config error", new Error("No remote configured")],
  ])("opens local-only without auth for %s", async (_name, configError) => {
    const { result, calls } = await load(configError);

    expect(result.meta.requestStatus).toBe("fulfilled");
    expect(result.payload).toMatchObject({
      isLocalOnly: true,
      isAuthless: true,
    });
    expect(calls).not.toContain("authLocalUserInfo");
    expect(calls).not.toContain("authLoginInteractive");
    expect(calls).not.toContain("repositoryInfo");
  });

  it("retries the config read after an inconclusive failure", async () => {
    const persisted = { path: OFFLINE_REPO_PATH, isLocalOnly: false };
    const first = await load(new Error("transient"), persisted);
    expect(first.calls).toContain("repositoryConfigGet");

    const second = await load(new Error("No remote configured"), persisted);
    expect(second.calls).toContain("repositoryConfigGet");
    expect(second.result.payload).toMatchObject({ isLocalOnly: true });
  });

  it("re-detects a persisted isLocalOnly: false on reopen", async () => {
    const { result, calls } = await load(new Error("No remote configured"), {
      path: OFFLINE_REPO_PATH,
      isLocalOnly: false,
    });

    expect(result.payload).toMatchObject({ isLocalOnly: true });
    expect(calls).toContain("repositoryConfigGet");
    expect(calls).not.toContain("authLocalUserInfo");
  });
});
