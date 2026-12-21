// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";

import { lore } from "@lore-vcs/sdk";
import { LoreEventTag, LoreLogLevel } from "@lore-vcs/sdk/types/enums";
import { ipcEvent } from "@shared/ipcEvents";
import { isCancellable } from "@shared/loreWorker";
import log from "electron-log";

import {
  __resetBusyInstanceCommandReposForTests,
  INSTANCE_COMMAND_INACTIVITY_TIMEOUT_MS,
  INSTANCE_LIFECYCLE_TIMEOUT_MS,
  initLoreIPC,
  shutdownLoreIPC,
  beginHandleShutdown,
  drainHandleClosesWithin,
} from "./lore";
import {
  __resetOwnLoreActivityForTests,
  isOwnLoreActivity,
  onMissedMetaChange,
} from "./ownLoreActivity";
import { createScratchCloneDirectory } from "../fs/scratchCloneDirectory";
import { createTmpFilesDir, removeTmpFilesDir } from "../fs/tmpFilesDir";
import { LORE_COMMAND_NAMES } from "../lore-allowlist";
import { broadCastEventToViews } from "../utils/broadcastEventToViews";
import {
  clearInProgressCommands,
  getInProgressCommands,
  recordCommandEvents,
  trackCommandStart,
} from "../utils/inProgressCommands";

import type * as CloneTargets from "../fs/cloneTargets";
import type { InvokeArguments, LoreInvokeResult } from "@shared/invoke";
import type { IpcMainInvokeEvent } from "electron";

// Mock external deps
vi.mock("@lore-vcs/sdk", () => ({
  lore: {
    logConfigure: vi.fn(),
    shutdown: vi.fn(),
  },
}));

vi.mock("electron", () => ({
  app: { getPath: () => "/tmp/logs" },
}));

vi.mock("electron-log", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("../utils/broadcastEventToViews", () => ({
  broadCastEventToViews: vi.fn(),
}));

const { runInWorkerMock, cancelMock, recycleWorkersMock } = vi.hoisted(() => ({
  runInWorkerMock: vi.fn(),
  cancelMock: vi.fn(),
  recycleWorkersMock: vi.fn(),
}));

vi.mock("./loreWorkerManager", () => ({
  runInWorker: runInWorkerMock,
  cancel: cancelMock,
  recycleWorkers: recycleWorkersMock,
  shutdownLoreWorker: vi.fn(),
  warmupLoreWorker: vi.fn(),
}));

const { beginCloneAttemptMock, endCloneAttemptMock, scopedCloneOwnerMock } =
  vi.hoisted(() => ({
    beginCloneAttemptMock: vi.fn(),
    endCloneAttemptMock: vi.fn(),
    // Identity, so the bookkeeping tests read the renderer's owner; the
    // scoping itself is pinned below and in cloneTargets.test.ts.
    scopedCloneOwnerMock: vi.fn((_senderId: number, owner: string) => owner),
  }));

vi.mock("../fs/cloneTargets", () => ({
  beginCloneAttempt: beginCloneAttemptMock,
  endCloneAttempt: endCloneAttemptMock,
  scopedCloneOwner: scopedCloneOwnerMock,
}));

const {
  admitAfterLoreSuccessMock,
  claimConfirmedTargetMock,
  claimParentCapabilityMock,
} = vi.hoisted(() => ({
  admitAfterLoreSuccessMock: vi.fn(),
  claimConfirmedTargetMock: vi.fn(() => true),
  claimParentCapabilityMock: vi.fn(() => true),
}));

vi.mock("../fs/repositoryRegistry", () => ({
  admitAfterLoreSuccess: admitAfterLoreSuccessMock,
  claimConfirmedTarget: claimConfirmedTargetMock,
  claimParentCapability: claimParentCapabilityMock,
}));

vi.mock("../utils/normalizeRepositoryPath", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  normalizeRepositoryPathAsync: vi.fn(async (p: string) => p),
}));

const { evictVerifiedRootMock } = vi.hoisted(() => ({
  evictVerifiedRootMock: vi.fn(),
}));

vi.mock("../utils/repositoryRoot", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  evictVerifiedRootByKey: evictVerifiedRootMock,
}));

// A real directory carrying a repository marker: main's loaded repository for
// every handler mounted below. It has to exist on disk because the invoke gate
// refuses a renderer-targeted call (auth*, repositoryStatus) whose root is not
// a repository, and a pinned call whose root is not the loaded one.
const loadedRoot = mkdtempSync(path.join(tmpdir(), "lore-invoke-root-"));
mkdirSync(path.join(loadedRoot, ".lore"), { recursive: true });
const getLoadedRoot = () => loadedRoot;

afterAll(() => {
  rmSync(loadedRoot, { recursive: true, force: true });
});

afterEach(() => {
  __resetBusyInstanceCommandReposForTests();
});

const { writeViewFileMock, cleanupViewFileMock } = vi.hoisted(() => ({
  writeViewFileMock: vi.fn(),
  cleanupViewFileMock: vi.fn(),
}));

vi.mock("./viewFile", () => ({
  writeViewFile: writeViewFileMock,
  cleanupViewFile: cleanupViewFileMock,
}));

// Helpers
function makeArgs(overrides: Partial<InvokeArguments> = {}): InvokeArguments {
  return {
    commandId: "cmd-1",
    // branchInfo: a read isCancellable keeps in-process, so these tests
    // exercise the in-process streaming path. Worker routing has its own
    // describe below.
    loreLibCall: "branchInfo" as InvokeArguments["loreLibCall"],
    loreLibArgs: {},
    repositoryPath: loadedRoot,
    ...overrides,
  };
}

let nextViewId = 1;

function makeSender() {
  return { id: nextViewId++, isDestroyed: () => false, send: vi.fn() };
}

function makeIpcEvent(sender = makeSender()): IpcMainInvokeEvent {
  return { sender } as unknown as IpcMainInvokeEvent;
}

// Produce an async iterable from an array of events.
async function* asyncIterFromEvents(
  events: Array<{ tag: string; data: Record<string, unknown> }>
) {
  for (const e of events) {
    yield e;
  }
}

// Produce an async iterable that throws on first iteration.
function throwingAsyncIter(error: Error) {
  return {
    [Symbol.asyncIterator]() {
      return this;
    },
    next() {
      return Promise.reject(error);
    },
  };
}

// Simulates an unresponsive Lore service.
function hangingAsyncIter() {
  return {
    [Symbol.asyncIterator]() {
      return this;
    },
    next() {
      return new Promise<never>(() => {});
    },
  };
}

// A slow-but-alive stream: each gap is inactivity the timer sees.
function delayedAsyncIterFromEvents(
  events: Array<{ tag: string; data: Record<string, unknown> }>,
  delayMs: number
) {
  let i = 0;
  return {
    [Symbol.asyncIterator]() {
      return this;
    },
    next(): Promise<IteratorResult<{ tag: string; data: unknown }>> {
      if (i >= events.length) {
        return Promise.resolve({ done: true, value: undefined });
      }
      const value = events[i++];
      return new Promise((resolve) => {
        setTimeout(() => resolve({ done: false, value }), delayMs);
      });
    },
  };
}

// An async iterable the test drives by hand: push() delivers an event to
// whichever next() is already waiting (or queues it), end() completes the
// stream. Lets a test resume a stream after the command has already timed out.
function controllableAsyncIter() {
  type Result = IteratorResult<{ tag: string; data: unknown }>;
  const waiting: Array<(result: Result) => void> = [];
  const queued: Result["value"][] = [];
  let done = false;
  return {
    iter: {
      [Symbol.asyncIterator]() {
        return this;
      },
      next(): Promise<Result> {
        if (queued.length > 0) {
          return Promise.resolve({ done: false, value: queued.shift() });
        }
        if (done) return Promise.resolve({ done: true, value: undefined });
        return new Promise((resolve) => waiting.push(resolve));
      },
    },
    push(value: Result["value"]) {
      const next = waiting.shift();
      if (next) {
        next({ done: false, value });
      } else {
        queued.push(value);
      }
    },
    end() {
      done = true;
      for (const resolve of waiting.splice(0)) {
        resolve({ done: true, value: undefined });
      }
    },
  };
}

describe("initLoreIPC", () => {
  let ipcMain: {
    handle: ReturnType<typeof vi.fn>;
    on: ReturnType<typeof vi.fn>;
  };
  let broadcastFn: ReturnType<typeof vi.fn>;
  let handler: (
    event: IpcMainInvokeEvent,
    args: InvokeArguments
  ) => Promise<LoreInvokeResult>;

  beforeEach(() => {
    vi.clearAllMocks();

    broadcastFn = vi.fn();
    vi.mocked(broadCastEventToViews).mockReturnValue(broadcastFn);

    ipcMain = { handle: vi.fn(), on: vi.fn() };

    initLoreIPC(
      ipcMain as unknown as Electron.IpcMain,
      () => [],
      getLoadedRoot
    );

    // Extract the handler registered for LORE_INVOKE
    handler = ipcMain.handle.mock.calls[0][1];
  });

  describe("credential-store changes recycle the long-lived workers", () => {
    it.each(["authLoginInteractive", "authLoginWithToken", "authLogout"])(
      "recycles the workers after %s",
      async (loreLibCall) => {
        vi.mocked(lore)[loreLibCall] = vi.fn().mockReturnValue({
          asyncIter: () => asyncIterFromEvents([]),
        });

        await handler(
          makeIpcEvent(),
          makeArgs({ loreLibCall: loreLibCall as never })
        );

        expect(recycleWorkersMock).toHaveBeenCalledTimes(1);
      }
    );

    // A failed login can still have written a token.
    it("recycles even when the login stream throws", async () => {
      vi.mocked(lore).authLoginInteractive = vi.fn().mockReturnValue({
        asyncIter: () => throwingAsyncIter(new Error("boom")),
      });

      await handler(
        makeIpcEvent(),
        makeArgs({ loreLibCall: "authLoginInteractive" as never })
      );

      expect(recycleWorkersMock).toHaveBeenCalledTimes(1);
    });

    it("leaves the workers alone for calls that do not touch credentials", async () => {
      vi.mocked(lore).branchInfo = vi.fn().mockReturnValue({
        asyncIter: () => asyncIterFromEvents([]),
      });

      await handler(makeIpcEvent(), makeArgs());

      expect(recycleWorkersMock).not.toHaveBeenCalled();
    });
  });

  it("sends LORE_EVENT to the caller via event.sender.send", async () => {
    const sender = makeSender();
    const event = makeIpcEvent(sender);
    const args = makeArgs();

    const events = [{ tag: LoreEventTag.COMPLETE, data: { status: 0 } }];
    vi.mocked(lore).branchInfo = vi.fn().mockReturnValue({
      asyncIter: () => asyncIterFromEvents(events),
    });

    await handler(event, args);

    expect(sender.send).toHaveBeenCalledWith(ipcEvent.LORE_EVENT, {
      commandId: "cmd-1",
      events,
    });
  });

  it("blanks the identity token before an auth event leaves main", async () => {
    const sender = makeSender();
    const tokenEvent = {
      tag: LoreEventTag.AUTH_USER_TOKEN,
      data: { id: "user-1", token: "secret-jwt", expires: 1 },
    };
    vi.mocked(lore).authLocalUserInfo = vi.fn().mockReturnValue({
      asyncIter: () =>
        asyncIterFromEvents([
          tokenEvent,
          { tag: LoreEventTag.COMPLETE, data: { status: 0 } },
        ]),
    });

    await handler(
      makeIpcEvent(sender),
      makeArgs({
        loreLibCall: "authLocalUserInfo" as InvokeArguments["loreLibCall"],
        repositoryPath: "",
        loreLibArgs: { withIdentityToken: true },
      })
    );

    const sent = JSON.stringify(sender.send.mock.calls);
    expect(sent).not.toContain("secret-jwt");
    expect(sender.send).toHaveBeenCalledWith(
      ipcEvent.LORE_EVENT,
      expect.objectContaining({
        events: expect.arrayContaining([
          { ...tokenEvent, data: { ...tokenEvent.data, token: "" } },
        ]),
      })
    );
  });

  it("does NOT broadcast LORE_EVENT to all views", async () => {
    const sender = makeSender();
    const event = makeIpcEvent(sender);
    const args = makeArgs();

    const events = [{ tag: LoreEventTag.COMPLETE, data: { status: 0 } }];
    vi.mocked(lore).branchInfo = vi.fn().mockReturnValue({
      asyncIter: () => asyncIterFromEvents(events),
    });

    await handler(event, args);

    // broadcast should be called for LORE_INVOKE and LORE_INVOKE_END, not LORE_EVENT
    for (const [channel] of broadcastFn.mock.calls) {
      expect(channel).not.toBe(ipcEvent.LORE_EVENT);
    }
  });

  it("also sends LORE_EVENT to other broadcasting views (e.g. console when expanded)", async () => {
    const sender = makeSender();
    const event = makeIpcEvent(sender);
    const consoleView = makeSender();
    const args = makeArgs();

    const events = [{ tag: LoreEventTag.COMPLETE, data: { status: 0 } }];
    vi.mocked(lore).branchInfo = vi.fn().mockReturnValue({
      asyncIter: () => asyncIterFromEvents(events),
    });

    // getBroadcastingViews returns the caller plus the console view (expanded).
    const localIpcMain = { handle: vi.fn(), on: vi.fn() };
    initLoreIPC(
      localIpcMain as unknown as Electron.IpcMain,
      () => [
        sender as unknown as Electron.WebContents,
        consoleView as unknown as Electron.WebContents,
      ],
      getLoadedRoot
    );
    const localHandler = localIpcMain.handle.mock.calls[0][1];

    await localHandler(event, args);

    // Caller gets exactly one copy (no double-send despite being in the list).
    expect(sender.send).toHaveBeenCalledTimes(1);
    // Console view gets its own copy.
    expect(consoleView.send).toHaveBeenCalledWith(ipcEvent.LORE_EVENT, {
      commandId: "cmd-1",
      events,
    });
  });

  it("does NOT send LORE_EVENT to the console when collapsed (no extra views)", async () => {
    const sender = makeSender();
    const event = makeIpcEvent(sender);
    const args = makeArgs();

    const events = [{ tag: LoreEventTag.COMPLETE, data: { status: 0 } }];
    vi.mocked(lore).branchInfo = vi.fn().mockReturnValue({
      asyncIter: () => asyncIterFromEvents(events),
    });

    // Collapsed: getBroadcastingViews returns only the caller.
    const localIpcMain = { handle: vi.fn(), on: vi.fn() };
    initLoreIPC(
      localIpcMain as unknown as Electron.IpcMain,
      () => [sender as unknown as Electron.WebContents],
      getLoadedRoot
    );
    const localHandler = localIpcMain.handle.mock.calls[0][1];

    await localHandler(event, args);

    // Caller still gets exactly one copy, nothing duplicated.
    expect(sender.send).toHaveBeenCalledTimes(1);
  });

  it("does not abort status synthesis when a send throws mid-stream (TOCTOU)", async () => {
    // sender passes isDestroyed() but throws on send — simulating the window
    // being torn down between the check and the send. safeSend must swallow it
    // so the stream still drains and the real COMPLETE status is synthesized.
    const sender = {
      id: nextViewId++,
      isDestroyed: () => false,
      send: vi.fn().mockImplementation(() => {
        throw new Error("Render frame was disposed before WebContents.send");
      }),
    };
    const event = makeIpcEvent(
      sender as unknown as ReturnType<typeof makeSender>
    );
    const args = makeArgs();

    vi.mocked(lore).branchInfo = vi.fn().mockReturnValue({
      asyncIter: () =>
        asyncIterFromEvents([
          { tag: "BRANCH_LIST_ENTRY" as LoreEventTag, data: { name: "main" } },
          { tag: LoreEventTag.COMPLETE, data: { status: 0 } },
        ]),
    });

    const result = await handler(event, args);

    // Throwing send is swallowed; terminal status is still synthesized.
    expect(result).toEqual({ status: 0, errorMessage: undefined });
  });

  it("skips destroyed broadcasting views when sending LORE_EVENT", async () => {
    const sender = makeSender();
    const event = makeIpcEvent(sender);
    const destroyedView = {
      id: 999,
      isDestroyed: () => true,
      send: vi.fn(),
    };
    const args = makeArgs();

    const events = [{ tag: LoreEventTag.COMPLETE, data: { status: 0 } }];
    vi.mocked(lore).branchInfo = vi.fn().mockReturnValue({
      asyncIter: () => asyncIterFromEvents(events),
    });

    const localIpcMain = { handle: vi.fn(), on: vi.fn() };
    initLoreIPC(
      localIpcMain as unknown as Electron.IpcMain,
      () => [
        sender as unknown as Electron.WebContents,
        destroyedView as unknown as Electron.WebContents,
      ],
      getLoadedRoot
    );
    const localHandler = localIpcMain.handle.mock.calls[0][1];

    await localHandler(event, args);

    expect(destroyedView.send).not.toHaveBeenCalled();
  });

  it("broadcasts LORE_INVOKE and LORE_INVOKE_END to all views", async () => {
    const sender = makeSender();
    const event = makeIpcEvent(sender);
    const args = makeArgs();

    vi.mocked(lore).branchInfo = vi.fn().mockReturnValue({
      asyncIter: () =>
        asyncIterFromEvents([
          { tag: LoreEventTag.COMPLETE, data: { status: 0 } },
        ]),
    });

    await handler(event, args);

    const broadcastChannels = broadcastFn.mock.calls.map(
      ([channel]: [string]) => channel
    );
    expect(broadcastChannels).toContain(ipcEvent.LORE_INVOKE);
    expect(broadcastChannels).toContain(ipcEvent.LORE_INVOKE_END);
  });

  it("includes metadata in event payload when present", async () => {
    const sender = makeSender();
    const event = makeIpcEvent(sender);
    const args = makeArgs({ metadata: { source: "test" } });

    const events = [{ tag: LoreEventTag.COMPLETE, data: { status: 0 } }];
    vi.mocked(lore).branchInfo = vi.fn().mockReturnValue({
      asyncIter: () => asyncIterFromEvents(events),
    });

    await handler(event, args);

    expect(sender.send).toHaveBeenCalledWith(ipcEvent.LORE_EVENT, {
      commandId: "cmd-1",
      events,
      metadata: { source: "test" },
    });
  });

  it("synthesizes status from COMPLETE event", async () => {
    const sender = makeSender();
    const event = makeIpcEvent(sender);
    const args = makeArgs();

    vi.mocked(lore).branchInfo = vi.fn().mockReturnValue({
      asyncIter: () =>
        asyncIterFromEvents([
          { tag: LoreEventTag.COMPLETE, data: { status: 0 } },
        ]),
    });

    const result = await handler(event, args);
    expect(result).toEqual({ status: 0, errorMessage: undefined });
  });

  it("reports the ERROR-level LOG message", async () => {
    const sender = makeSender();
    const event = makeIpcEvent(sender);
    const args = makeArgs();

    vi.mocked(lore).branchInfo = vi.fn().mockReturnValue({
      asyncIter: () =>
        asyncIterFromEvents([
          {
            tag: LoreEventTag.LOG,
            data: { level: LoreLogLevel.ERROR, message: "richer log error" },
          },
          { tag: LoreEventTag.COMPLETE, data: { status: 1 } },
        ]),
    });

    const result = await handler(event, args);
    expect(result).toEqual({ status: 1, errorMessage: "richer log error" });
  });

  it("strips variant suffix from ERROR-level LOG messages", async () => {
    const sender = makeSender();
    const event = makeIpcEvent(sender);
    const args = makeArgs();

    vi.mocked(lore).branchInfo = vi.fn().mockReturnValue({
      asyncIter: () =>
        asyncIterFromEvents([
          {
            tag: LoreEventTag.LOG,
            data: {
              level: LoreLogLevel.ERROR,
              message: "error msg | Variant(details)",
            },
          },
          { tag: LoreEventTag.COMPLETE, data: { status: 1 } },
        ]),
    });

    const result = await handler(event, args);
    expect(result.errorMessage).toBe("error msg");
  });

  it("returns failure status when stream terminates abnormally", async () => {
    const sender = makeSender();
    const event = makeIpcEvent(sender);
    const args = makeArgs();

    vi.mocked(lore).branchInfo = vi.fn().mockReturnValue({
      asyncIter: () => throwingAsyncIter(new Error("stream crash")),
    });

    const result = await handler(event, args);
    expect(result.status).toBe(1);
  });

  it("synthesizes a status-carrying message when a failure emits neither ERROR nor an ERROR-level LOG", async () => {
    const sender = makeSender();
    const event = makeIpcEvent(sender);
    const args = makeArgs();

    vi.mocked(lore).branchInfo = vi.fn().mockReturnValue({
      asyncIter: () =>
        asyncIterFromEvents([
          { tag: LoreEventTag.COMPLETE, data: { status: 1 } },
        ]),
    });

    const result = await handler(event, args);
    expect(result.status).toBe(1);
    expect(result.errorMessage).toContain("status 1");
    expect(log.error).toHaveBeenCalledWith(
      expect.stringContaining("no error detail")
    );
  });

  it("still broadcasts LORE_INVOKE_END on abnormal termination", async () => {
    const sender = makeSender();
    const event = makeIpcEvent(sender);
    const args = makeArgs();

    vi.mocked(lore).branchInfo = vi.fn().mockReturnValue({
      asyncIter: () => throwingAsyncIter(new Error("stream crash")),
    });

    await handler(event, args);

    const broadcastChannels = broadcastFn.mock.calls.map(
      ([channel]: [string]) => channel
    );
    expect(broadcastChannels).toContain(ipcEvent.LORE_INVOKE_END);
  });

  describe("own Lore activity", () => {
    const afterQuietWindow = () => Date.now() + 60_000;

    beforeEach(() => {
      __resetOwnLoreActivityForTests();
    });

    it("marks the repository busy only while the command runs", async () => {
      let finish = () => {};
      const gate = new Promise<void>((resolve) => {
        finish = resolve;
      });
      vi.mocked(lore).branchInfo = vi.fn().mockReturnValue({
        asyncIter: async function* () {
          await gate;
          yield { tag: LoreEventTag.COMPLETE, data: { status: 0 } };
        },
      });

      const running = handler(makeIpcEvent(), makeArgs());
      await vi.waitFor(() => expect(lore.branchInfo).toHaveBeenCalled());
      expect(isOwnLoreActivity(loadedRoot, afterQuietWindow())).toBe(true);

      finish();
      await running;
      expect(isOwnLoreActivity(loadedRoot)).toBe(true);
      expect(isOwnLoreActivity(loadedRoot, afterQuietWindow())).toBe(false);
    });

    it("releases the repository when the stream throws", async () => {
      vi.mocked(lore).branchInfo = vi.fn().mockReturnValue({
        asyncIter: () => throwingAsyncIter(new Error("stream crash")),
      });

      await handler(makeIpcEvent(), makeArgs());

      expect(isOwnLoreActivity(loadedRoot, afterQuietWindow())).toBe(false);
    });

    describe("epoch ownership", () => {
      const mutableFolder = path.join(loadedRoot, ".lore", "mutable");
      const writeEpoch = (counter: bigint) => {
        const buffer = Buffer.alloc(16);
        buffer.writeBigUInt64LE(counter, 8);
        writeFileSync(path.join(mutableFolder, "epoch"), buffer);
      };
      const switchThatAdvancesTo = (counter: bigint, status: number) => {
        vi.mocked(lore).branchSwitch = vi.fn().mockReturnValue({
          asyncIter: async function* () {
            writeEpoch(counter);
            yield { tag: LoreEventTag.COMPLETE, data: { status } };
          },
        });
      };
      let missed: ReturnType<typeof vi.fn>;

      beforeEach(() => {
        mkdirSync(mutableFolder, { recursive: true });
        writeEpoch(7n);
        missed = vi.fn();
        onMissedMetaChange(missed);
      });

      afterEach(() => {
        rmSync(mutableFolder, { recursive: true, force: true });
      });

      it("credits an advance to a successful own write", async () => {
        switchThatAdvancesTo(8n, 0);

        await handler(
          makeIpcEvent(),
          makeArgs({ loreLibCall: "branchSwitch" as never })
        );

        expect(missed).not.toHaveBeenCalled();
      });

      it("reports an outside write during an own write that failed", async () => {
        switchThatAdvancesTo(8n, 1);

        await handler(
          makeIpcEvent(),
          makeArgs({ loreLibCall: "branchSwitch" as never })
        );

        expect(missed).toHaveBeenCalledExactlyOnceWith(
          loadedRoot,
          "outsideWrite"
        );
      });
    });
  });

  it("rejects a missing payload", async () => {
    const event = makeIpcEvent();
    for (const payload of [null, undefined]) {
      await expect(
        handler(event, payload as unknown as InvokeArguments)
      ).rejects.toThrow("Invalid lore method");
    }
  });

  it("throws on missing loreLibCall", async () => {
    const event = makeIpcEvent();
    const args = makeArgs({
      loreLibCall: "" as InvokeArguments["loreLibCall"],
    });

    await expect(handler(event, args)).rejects.toThrow("Invalid lore method");
  });

  it.each([undefined, null])(
    "rejects a %s payload through the single handler path",
    async (payload) => {
      await expect(
        handler(makeIpcEvent(), payload as unknown as InvokeArguments)
      ).rejects.toThrow("Invalid lore method");
    }
  );

  describe("command allow-list", () => {
    let onCommandStart: ReturnType<typeof vi.fn>;
    let gatedHandler: typeof handler;
    const sdkMembers = [
      "storageGetFile",
      "storagePutFile",
      "repositoryDelete",
      "logConfigure",
      "shutdown",
    ];

    beforeEach(() => {
      onCommandStart = vi.fn();
      const localIpcMain = { handle: vi.fn(), on: vi.fn() };
      initLoreIPC(
        localIpcMain as unknown as Electron.IpcMain,
        () => [],
        getLoadedRoot,
        onCommandStart
      );
      gatedHandler = localIpcMain.handle.mock.calls[0][1];
      // initLoreIPC calls logConfigure itself; only calls after this count.
      for (const name of sdkMembers) {
        vi.mocked(lore)[name] = vi.fn().mockReturnValue({
          asyncIter: () => asyncIterFromEvents([]),
        });
      }
      vi.mocked(log.info).mockClear();
    });

    it.each<[string, unknown]>([
      ...sdkMembers.map((name): [string, unknown] => [name, name]),
      ["constructor", "constructor"],
      ["__proto__", "__proto__"],
      ["an unknown name", "notARealLoreCommand"],
      ["a non-string", { toString: () => "branchInfo" }],
      ["an empty name", ""],
    ])("refuses %s before any side effect", async (_label, loreLibCall) => {
      await expect(
        gatedHandler(
          makeIpcEvent(),
          makeArgs({ loreLibCall: loreLibCall as never })
        )
      ).rejects.toThrow("Invalid lore method");

      for (const name of sdkMembers) {
        expect(vi.mocked(lore)[name]).not.toHaveBeenCalled();
      }
      expect(broadcastFn).not.toHaveBeenCalled();
      expect(onCommandStart).not.toHaveBeenCalled();
      expect(runInWorkerMock).not.toHaveBeenCalled();
      expect(beginCloneAttemptMock).not.toHaveBeenCalled();
      expect(log.info).not.toHaveBeenCalled();
      expect(log.warn).toHaveBeenCalledWith(
        expect.stringContaining("Refused lore invoke")
      );
    });

    it("names the refused call in the warning", async () => {
      await expect(
        gatedHandler(
          makeIpcEvent(),
          makeArgs({ loreLibCall: "storageGetFile" as never })
        )
      ).rejects.toThrow();

      expect(log.warn).toHaveBeenCalledWith(
        expect.stringContaining('"storageGetFile"')
      );
    });
  });

  it("overrides a renderer-supplied repositoryPath on the global args", async () => {
    const sdkCall = vi.fn().mockReturnValue({
      asyncIter: () =>
        asyncIterFromEvents([
          { tag: LoreEventTag.COMPLETE, data: { status: 0 } },
        ]),
    });
    vi.mocked(lore).branchInfo = sdkCall;

    await handler(
      makeIpcEvent(),
      makeArgs({
        loreGlobalArgs: {
          repositoryPath: "/evil",
        } as InvokeArguments["loreGlobalArgs"],
      })
    );

    expect(sdkCall.mock.calls[0][0].repositoryPath).toBe(loadedRoot);
  });

  // "" is never a real path, and the native binding would search for it from
  // the process cwd (the install dir when packaged) and log a spurious
  // "Repository not found".
  // authUserInfo: an in-process call the gate lets run with no repository.
  it("normalizes an empty repositoryPath to undefined", async () => {
    const sdkCall = vi.fn().mockReturnValue({
      asyncIter: () =>
        asyncIterFromEvents([
          { tag: LoreEventTag.COMPLETE, data: { status: 0 } },
        ]),
    });
    vi.mocked(lore).authUserInfo = sdkCall;

    await handler(
      makeIpcEvent(),
      makeArgs({
        loreLibCall: "authUserInfo" as InvokeArguments["loreLibCall"],
        repositoryPath: "",
      })
    );

    expect(sdkCall.mock.calls[0][0].repositoryPath).toBeUndefined();
  });

  it("calls onCommandStart and onCommandEnd callbacks", async () => {
    vi.clearAllMocks();

    const onCommandStart = vi.fn();
    const onCommandEnd = vi.fn();
    broadcastFn = vi.fn();
    vi.mocked(broadCastEventToViews).mockReturnValue(broadcastFn);

    const localIpcMain = { handle: vi.fn(), on: vi.fn() };
    initLoreIPC(
      localIpcMain as unknown as Electron.IpcMain,
      () => [],
      getLoadedRoot,
      onCommandStart,
      onCommandEnd
    );

    const localHandler = localIpcMain.handle.mock.calls[0][1];
    const sender = makeSender();
    const event = makeIpcEvent(sender);
    const args = makeArgs();

    vi.mocked(lore).branchInfo = vi.fn().mockReturnValue({
      asyncIter: () =>
        asyncIterFromEvents([
          { tag: LoreEventTag.COMPLETE, data: { status: 0 } },
        ]),
    });

    await localHandler(event, args);

    expect(onCommandStart).toHaveBeenCalledWith(args);
    expect(onCommandEnd).toHaveBeenCalledWith("cmd-1");
  });

  it("coalesces a whole stream into ONE ordered batch message", async () => {
    const sender = makeSender();
    const event = makeIpcEvent(sender);
    const args = makeArgs();

    const events = [
      { tag: "BRANCH_LIST_BEGIN" as LoreEventTag, data: {} },
      { tag: "BRANCH_LIST_ENTRY" as LoreEventTag, data: { name: "main" } },
      { tag: "BRANCH_LIST_END" as LoreEventTag, data: {} },
      { tag: LoreEventTag.COMPLETE, data: { status: 0 } },
    ];
    vi.mocked(lore).branchInfo = vi.fn().mockReturnValue({
      asyncIter: () => asyncIterFromEvents(events),
    });

    await handler(event, args);

    expect(sender.send).toHaveBeenCalledTimes(1);
    expect(sender.send).toHaveBeenCalledWith(ipcEvent.LORE_EVENT, {
      commandId: "cmd-1",
      events,
    });
  });

  it("drops LOG noise from the caller batch but keeps it for the console", async () => {
    const sender = makeSender();
    const consoleView = makeSender();
    const event = makeIpcEvent(sender);
    const args = makeArgs();

    const debugLog = {
      tag: LoreEventTag.LOG,
      data: { level: LoreLogLevel.DEBUG, message: "chatter", location: "x" },
    };
    const entry = {
      tag: "BRANCH_LIST_ENTRY" as LoreEventTag,
      data: { name: "main" },
    };
    const complete = { tag: LoreEventTag.COMPLETE, data: { status: 0 } };

    vi.mocked(lore).branchInfo = vi.fn().mockReturnValue({
      asyncIter: () => asyncIterFromEvents([debugLog, entry, complete]),
    });

    const localIpcMain = { handle: vi.fn(), on: vi.fn() };
    initLoreIPC(
      localIpcMain as unknown as Electron.IpcMain,
      () => [
        sender as unknown as Electron.WebContents,
        consoleView as unknown as Electron.WebContents,
      ],
      getLoadedRoot
    );
    const localHandler = localIpcMain.handle.mock.calls[0][1];

    await localHandler(event, args);

    expect(sender.send).toHaveBeenCalledWith(ipcEvent.LORE_EVENT, {
      commandId: "cmd-1",
      events: [entry, complete],
    });
    expect(consoleView.send).toHaveBeenCalledWith(ipcEvent.LORE_EVENT, {
      commandId: "cmd-1",
      events: [debugLog, entry, complete],
    });
  });

  it("keeps the LOG events renderer auth logic reads", async () => {
    const sender = makeSender();
    const event = makeIpcEvent(sender);
    const args = makeArgs();

    const grpcLog = {
      tag: LoreEventTag.LOG,
      data: {
        level: LoreLogLevel.DEBUG,
        message: "connecting",
        location: "lore_transport::grpc::client",
      },
    };
    const notAuthed = {
      tag: LoreEventTag.LOG,
      data: {
        level: LoreLogLevel.INFO,
        message: "Not authenticated",
        location: "lorecore::error",
      },
    };
    const complete = { tag: LoreEventTag.COMPLETE, data: { status: 0 } };

    vi.mocked(lore).branchInfo = vi.fn().mockReturnValue({
      asyncIter: () => asyncIterFromEvents([grpcLog, notAuthed, complete]),
    });

    await handler(event, args);

    expect(sender.send).toHaveBeenCalledWith(ipcEvent.LORE_EVENT, {
      commandId: "cmd-1",
      events: [grpcLog, notAuthed, complete],
    });
  });

  // The sync-progress toast is driven entirely off these three tags. They are
  // non-LOG, so the caller filter must pass them through untouched — a filter
  // that ever narrowed to an allowlist would silently leave the bar spinning.
  it("delivers the sync-progress events a branch switch streams", async () => {
    const sender = makeSender();
    const event = makeIpcEvent(sender);
    const args = makeArgs({
      loreLibCall: "branchSwitch" as InvokeArguments["loreLibCall"],
    });

    const target = {
      tag: "REVISION_SYNC_TARGET" as LoreEventTag,
      data: { branchName: "main", targetRevisionNumber: 42 },
    };
    const progress = {
      tag: "REVISION_SYNC_PROGRESS" as LoreEventTag,
      data: {
        fileUpdate: 3,
        fileUpdateTotal: 10,
        bytesUpdate: 30,
        bytesUpdateTotal: 100,
        discoveryComplete: true,
      },
    };
    const switchEnd = {
      tag: "BRANCH_SWITCH_END" as LoreEventTag,
      data: { branch: {} },
    };
    const debugLog = {
      tag: LoreEventTag.LOG,
      data: {
        level: LoreLogLevel.DEBUG,
        message: "realizing",
        location: "lorecore::sync",
      },
    };
    const complete = { tag: LoreEventTag.COMPLETE, data: { status: 0 } };

    vi.mocked(lore).branchSwitch = vi.fn().mockReturnValue({
      asyncIter: () =>
        asyncIterFromEvents([target, progress, debugLog, switchEnd, complete]),
    });

    await handler(event, args);

    // One batch, LOG noise dropped, every progress event kept in order.
    expect(sender.send).toHaveBeenCalledWith(ipcEvent.LORE_EVENT, {
      commandId: "cmd-1",
      events: [target, progress, switchEnd, complete],
    });
  });

  // Acceptance: cold branchList sent 735 IPC messages (649 entries + 80 LOG +
  // lifecycle). The 500-event cap is the only flush trigger when a stream
  // drains in microtasks, so the count is deterministic here.
  it("cuts a 729-event stream from 729 sends to 2 (>10x)", async () => {
    const sender = makeSender();
    const event = makeIpcEvent(sender);
    const args = makeArgs();

    const stream = [
      ...Array.from({ length: 649 }, (_, i) => ({
        tag: "BRANCH_LIST_ENTRY" as LoreEventTag,
        data: { id: `b-${i}`, name: `b-${i}` },
      })),
      ...Array.from({ length: 79 }, (_, i) => ({
        tag: LoreEventTag.LOG,
        data: { level: LoreLogLevel.DEBUG, message: `log ${i}` },
      })),
      { tag: LoreEventTag.COMPLETE, data: { status: 0 } },
    ];
    vi.mocked(lore).branchInfo = vi.fn().mockReturnValue({
      asyncIter: () => asyncIterFromEvents(stream),
    });

    await handler(event, args);

    expect(sender.send).toHaveBeenCalledTimes(2);

    // Identical final content: every event the caller is entitled to, in order.
    const delivered = sender.send.mock.calls.flatMap(
      ([, payload]: [string, { events: unknown[] }]) => payload.events
    );
    expect(delivered).toEqual(stream.filter((e) => e.tag !== LoreEventTag.LOG));
  });

  it("flushes the batch before broadcasting LORE_INVOKE_END", async () => {
    const order: string[] = [];
    const sender = {
      id: nextViewId++,
      isDestroyed: () => false,
      send: vi.fn(() => order.push("events")),
    };
    const event = makeIpcEvent(
      sender as unknown as ReturnType<typeof makeSender>
    );
    const args = makeArgs();

    broadcastFn.mockImplementation((channel: string) => {
      if (channel === ipcEvent.LORE_INVOKE_END) order.push("invoke-end");
    });

    vi.mocked(lore).branchInfo = vi.fn().mockReturnValue({
      asyncIter: () =>
        asyncIterFromEvents([
          { tag: LoreEventTag.COMPLETE, data: { status: 0 } },
        ]),
    });

    await handler(event, args);

    expect(order).toEqual(["events", "invoke-end"]);
  });

  it("shows the results phase, delivers the last batch, then ends the command", async () => {
    const order: string[] = [];
    const sender = {
      id: nextViewId++,
      isDestroyed: () => false,
      send: vi.fn(() => order.push("events")),
    };
    const event = makeIpcEvent(
      sender as unknown as ReturnType<typeof makeSender>
    );
    broadcastFn.mockImplementation(
      (channel: string, payload?: { commands: { phase: string }[] }) => {
        if (channel === ipcEvent.LORE_IN_FLIGHT) {
          order.push(
            payload && payload.commands.length > 0
              ? `in-flight:${payload.commands[0].phase}`
              : "in-flight:end"
          );
        } else if (channel === ipcEvent.LORE_INVOKE_END) {
          order.push("invoke-end");
        }
      }
    );
    const start = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(start);
    const timedIpc = { handle: vi.fn(), on: vi.fn() };
    initLoreIPC(
      timedIpc as unknown as Electron.IpcMain,
      () => [],
      getLoadedRoot
    );
    const timedHandler = timedIpc.handle.mock.calls[0][1];
    vi.mocked(lore).branchInfo = vi.fn().mockReturnValue({
      asyncIter: async function* () {
        nowSpy.mockReturnValue(start + 10_000);
        yield { tag: LoreEventTag.COMPLETE, data: { status: 0 } };
      },
    });

    try {
      await timedHandler(event, makeArgs());
    } finally {
      nowSpy.mockRestore();
    }

    expect(order).toEqual([
      "in-flight:showingResults",
      "events",
      "in-flight:end",
      "invoke-end",
    ]);
  });
});

// ref 24760: the console is not a broadcasting view while collapsed, so a
// command's events have to reach the replay buffer regardless — otherwise
// expanding the console mid-branch-switch shows an empty row.
describe("initLoreIPC — console replay buffer", () => {
  let handler: (
    event: IpcMainInvokeEvent,
    args: InvokeArguments
  ) => Promise<LoreInvokeResult>;

  beforeEach(() => {
    vi.clearAllMocks();
    clearInProgressCommands();
    vi.mocked(broadCastEventToViews).mockReturnValue(vi.fn());

    const ipcMain = { handle: vi.fn(), on: vi.fn() };
    // No onCommandEnd: the assertions stand in for a replay requested while
    // the command is still running, which is the reported case.
    initLoreIPC(
      ipcMain as unknown as Electron.IpcMain,
      () => [],
      getLoadedRoot,
      trackCommandStart,
      undefined,
      recordCommandEvents
    );
    handler = ipcMain.handle.mock.calls[0][1];
  });

  it("records a collapsed console's missed events for the replay", async () => {
    const events = [
      { tag: "BRANCH_SWITCH_BEGIN" as LoreEventTag, data: {} },
      { tag: "BRANCH_SWITCH_PROGRESS" as LoreEventTag, data: { done: 1 } },
    ];
    vi.mocked(lore).branchSwitch = vi.fn().mockReturnValue({
      asyncIter: () => asyncIterFromEvents(events),
    });

    await handler(
      makeIpcEvent(),
      makeArgs({
        loreLibCall: "branchSwitch" as InvokeArguments["loreLibCall"],
      })
    );

    const [command] = getInProgressCommands();
    expect(command.args.commandId).toBe("cmd-1");
    expect(command.events).toEqual(events);
  });

  it("buffers the unfiltered batch, not just the caller-relevant events", async () => {
    const debugLog = {
      tag: LoreEventTag.LOG,
      data: { level: LoreLogLevel.DEBUG, message: "chatter", location: "x" },
    };
    const complete = { tag: LoreEventTag.COMPLETE, data: { status: 0 } };
    vi.mocked(lore).branchSwitch = vi.fn().mockReturnValue({
      asyncIter: () => asyncIterFromEvents([debugLog, complete]),
    });

    await handler(
      makeIpcEvent(),
      makeArgs({
        loreLibCall: "branchSwitch" as InvokeArguments["loreLibCall"],
      })
    );

    expect(getInProgressCommands()[0].events).toEqual([debugLog, complete]);
  });
});

// The worker-vs-in-process fork in initLoreIPC had no coverage of its own: the
// tests above all exercise branchInfo, which isCancellable always routes
// in-process. These pin the branch the cancel feature hinges on.
describe("initLoreIPC — worker routing", () => {
  let ipcMain: {
    handle: ReturnType<typeof vi.fn>;
    on: ReturnType<typeof vi.fn>;
  };
  let broadcastFn: ReturnType<typeof vi.fn>;
  let handler: (
    event: IpcMainInvokeEvent,
    args: InvokeArguments
  ) => Promise<LoreInvokeResult>;

  // repositoryStatus with scan:true — the long filesystem scan, not the count.
  function scanArgs(overrides: Partial<InvokeArguments> = {}): InvokeArguments {
    return makeArgs({
      loreLibCall: "repositoryStatus" as InvokeArguments["loreLibCall"],
      loreLibArgs: { scan: true },
      ...overrides,
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    broadcastFn = vi.fn();
    vi.mocked(broadCastEventToViews).mockReturnValue(broadcastFn);
    ipcMain = { handle: vi.fn(), on: vi.fn() };
    initLoreIPC(
      ipcMain as unknown as Electron.IpcMain,
      () => [],
      getLoadedRoot
    );
    handler = ipcMain.handle.mock.calls[0][1];
  });

  it("routes a scanning repositoryStatus to the worker, not the in-process SDK", async () => {
    const sdkCall = vi.fn();
    vi.mocked(lore).repositoryStatus = sdkCall;
    runInWorkerMock.mockResolvedValue({ status: 0, errorMessage: undefined });

    await handler(makeIpcEvent(), scanArgs());

    expect(runInWorkerMock).toHaveBeenCalledTimes(1);
    expect(runInWorkerMock.mock.calls[0][0]).toMatchObject({
      loreLibCall: "repositoryStatus",
      commandId: "cmd-1",
    });
    expect(sdkCall).not.toHaveBeenCalled();
  });

  it("keeps a non-cancellable call in-process", async () => {
    vi.mocked(lore).branchInfo = vi.fn().mockReturnValue({
      asyncIter: () =>
        asyncIterFromEvents([
          { tag: LoreEventTag.COMPLETE, data: { status: 0 } },
        ]),
    });

    await handler(makeIpcEvent(), makeArgs());

    expect(runInWorkerMock).not.toHaveBeenCalled();
  });

  it("maps the worker's result onto { status, errorMessage }", async () => {
    runInWorkerMock.mockResolvedValue({
      status: 3,
      errorMessage: "scan exploded",
    });

    const result = await handler(makeIpcEvent(), scanArgs());

    expect(result).toEqual({ status: 3, errorMessage: "scan exploded" });
  });

  // Worker-routed events must go through the same batcher and caller-relevance
  // filter as in-process ones, or the LORE_EVENT contract differs by lane.
  it("delivers worker events to the caller through the same batched path", async () => {
    const sender = makeSender();
    const events = [{ tag: LoreEventTag.COMPLETE, data: { status: 0 } }];
    runInWorkerMock.mockImplementation(
      async (_args: InvokeArguments, onEvent: (e: unknown) => void) => {
        for (const e of events) onEvent(e);
        return { status: 0, errorMessage: undefined };
      }
    );

    await handler(makeIpcEvent(sender), scanArgs());

    expect(sender.send).toHaveBeenCalledWith(ipcEvent.LORE_EVENT, {
      commandId: "cmd-1",
      events,
    });
  });

  // Only the view that started a command may cancel it.
  describe("LORE_INVOKE_CANCEL", () => {
    function startScan(sender: ReturnType<typeof makeSender>) {
      let finish: (result: LoreInvokeResult) => void = () => {};
      runInWorkerMock.mockReturnValueOnce(
        new Promise<LoreInvokeResult>((resolve) => (finish = resolve))
      );
      const done = handler(
        makeIpcEvent(sender),
        scanArgs({ commandId: "cmd-42" })
      );
      return { done, finish };
    }

    function cancelListener() {
      const [channel, listener] = ipcMain.on.mock.calls[0];
      expect(channel).toBe(ipcEvent.LORE_INVOKE_CANCEL);
      return listener as (
        event: unknown,
        commandId: unknown,
        reason?: unknown
      ) => void;
    }

    it("cancels a command for the view that started it", async () => {
      const sender = makeSender();
      const { done, finish } = startScan(sender);
      await vi.waitFor(() => expect(runInWorkerMock).toHaveBeenCalled());

      cancelListener()({ sender }, "cmd-42");

      expect(cancelMock).toHaveBeenCalledWith("cmd-42", undefined);
      finish({ status: 0 });
      await done;
    });

    it.each([
      ["branchSwitch", "branchSwitch"],
      ["superseded", "superseded"],
      ["an unknown reason", undefined],
    ])("forwards %s to the worker manager", async (_label, expected) => {
      const sender = makeSender();
      const { done, finish } = startScan(sender);
      await vi.waitFor(() => expect(runInWorkerMock).toHaveBeenCalled());

      const sent = _label === "an unknown reason" ? "bogus" : expected;
      cancelListener()({ sender }, "cmd-42", sent);

      expect(cancelMock).toHaveBeenCalledWith("cmd-42", expected);
      finish({ status: 0 });
      await done;
    });

    it("refuses a cancel from another view", async () => {
      const { done, finish } = startScan(makeSender());
      await vi.waitFor(() => expect(runInWorkerMock).toHaveBeenCalled());

      cancelListener()({ sender: makeSender() }, "cmd-42");

      expect(cancelMock).not.toHaveBeenCalled();
      finish({ status: 0 });
      await done;
    });

    it.each([
      ["an id that is not running", "cmd-unknown"],
      ["a non-string id", 42],
    ])("ignores %s", (_label, commandId) => {
      cancelListener()({ sender: makeSender() }, commandId);

      expect(cancelMock).not.toHaveBeenCalled();
    });

    it("refuses a cancel once the command has finished", async () => {
      const sender = makeSender();
      const { done, finish } = startScan(sender);
      await vi.waitFor(() => expect(runInWorkerMock).toHaveBeenCalled());
      finish({ status: 0 });
      await done;

      cancelListener()({ sender }, "cmd-42");

      expect(cancelMock).not.toHaveBeenCalled();
    });
  });

  // A reused id would take over the running command's stream.
  it("refuses a second invoke under an id that is still running", async () => {
    let finish: (result: LoreInvokeResult) => void = () => {};
    runInWorkerMock.mockReturnValueOnce(
      new Promise<LoreInvokeResult>((resolve) => (finish = resolve))
    );
    const first = handler(makeIpcEvent(), scanArgs({ commandId: "cmd-7" }));
    await vi.waitFor(() => expect(runInWorkerMock).toHaveBeenCalledTimes(1));

    await expect(
      handler(makeIpcEvent(), scanArgs({ commandId: "cmd-7" }))
    ).rejects.toThrow("Invalid lore command id");
    expect(runInWorkerMock).toHaveBeenCalledTimes(1);

    finish({ status: 0 });
    await first;
    runInWorkerMock.mockResolvedValueOnce({ status: 0 });
    await expect(
      handler(makeIpcEvent(), scanArgs({ commandId: "cmd-7" }))
    ).resolves.toMatchObject({ status: 0 });
  });

  it.each([
    ["an empty id", ""],
    ["an over-long id", "x".repeat(257)],
    ["a non-string id", 7],
  ])("refuses %s", async (_label, commandId) => {
    await expect(
      handler(
        makeIpcEvent(),
        scanArgs({ commandId: commandId as unknown as string })
      )
    ).rejects.toThrow("Invalid lore command id");
    expect(runInWorkerMock).not.toHaveBeenCalled();
  });

  it("frees the id when the policy refuses the call", async () => {
    await expect(
      handler(makeIpcEvent(), scanArgs({ repositoryPath: "relative/path" }))
    ).rejects.toThrow();
    runInWorkerMock.mockResolvedValueOnce({ status: 0 });

    await expect(handler(makeIpcEvent(), scanArgs())).resolves.toMatchObject({
      status: 0,
    });
  });
});

describe("initLoreIPC — instance command timeout", () => {
  let ipcMain: {
    handle: ReturnType<typeof vi.fn>;
    on: ReturnType<typeof vi.fn>;
  };
  let handler: (
    event: IpcMainInvokeEvent,
    args: InvokeArguments
  ) => Promise<LoreInvokeResult>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(broadCastEventToViews).mockReturnValue(vi.fn());
    ipcMain = { handle: vi.fn(), on: vi.fn() };
    initLoreIPC(
      ipcMain as unknown as Electron.IpcMain,
      () => [],
      getLoadedRoot,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      () => Promise.resolve(true)
    );
    handler = ipcMain.handle.mock.calls[0][1];
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // Move is a relocation target (see assertSafeRelocationTarget in
  // loreInvokePolicy.ts) and needs a valid targetPath to get past policy.
  const targetPath = path.join(loadedRoot, "..", "instance-target");

  it.each([
    ["repositoryInstanceDelete", {}],
    ["repositoryInstanceMove", { targetPath }],
  ] as const)(
    "fails %s instead of hanging once it times out",
    async (loreLibCall, loreLibArgs) => {
      vi.useFakeTimers();
      vi.mocked(lore)[loreLibCall] = vi.fn().mockReturnValue({
        asyncIter: () => hangingAsyncIter(),
      });

      const result = handler(
        makeIpcEvent(),
        makeArgs({ loreLibCall: loreLibCall as never, loreLibArgs })
      );
      await vi.advanceTimersByTimeAsync(INSTANCE_COMMAND_INACTIVITY_TIMEOUT_MS);

      await expect(result).resolves.toMatchObject({
        status: 1,
        errorMessage: expect.stringContaining("No response"),
      });
    }
  );

  it("keeps waiting past the window as long as progress events keep arriving", async () => {
    vi.useFakeTimers();
    const tick = INSTANCE_COMMAND_INACTIVITY_TIMEOUT_MS - 1000;
    const progressEvents = Array.from({ length: 5 }, () => ({
      tag: LoreEventTag.REPOSITORY_INSTANCE_DELETE_PROGRESS,
      data: { phase: "DELETING_FILES" },
    }));
    vi.mocked(lore).repositoryInstanceDelete = vi.fn().mockReturnValue({
      asyncIter: () =>
        delayedAsyncIterFromEvents(
          [
            ...progressEvents,
            { tag: LoreEventTag.COMPLETE, data: { status: 0 } },
          ],
          tick
        ),
    });

    const result = handler(
      makeIpcEvent(),
      makeArgs({ loreLibCall: "repositoryInstanceDelete" as never })
    );
    await vi.advanceTimersByTimeAsync(tick * (progressEvents.length + 1));

    await expect(result).resolves.toEqual({
      status: 0,
      errorMessage: undefined,
    });
  });

  it("still times out if the stream goes quiet after some activity", async () => {
    vi.useFakeTimers();
    let sawBegin = false;
    vi.mocked(lore).repositoryInstanceDelete = vi.fn().mockReturnValue({
      asyncIter: () => ({
        [Symbol.asyncIterator]() {
          return this;
        },
        next() {
          if (!sawBegin) {
            sawBegin = true;
            return Promise.resolve({
              done: false,
              value: {
                tag: LoreEventTag.REPOSITORY_INSTANCE_DELETE_BEGIN,
                data: { isSwfs: false },
              },
            });
          }
          return new Promise<never>(() => {});
        },
      }),
    });

    const result = handler(
      makeIpcEvent(),
      makeArgs({ loreLibCall: "repositoryInstanceDelete" as never })
    );
    await vi.advanceTimersByTimeAsync(INSTANCE_COMMAND_INACTIVITY_TIMEOUT_MS);

    await expect(result).resolves.toMatchObject({
      status: 1,
      errorMessage: expect.stringContaining("No response"),
    });
  });

  it("resolves normally when the command finishes before the timeout", async () => {
    vi.useFakeTimers();
    vi.mocked(lore).repositoryInstanceDelete = vi.fn().mockReturnValue({
      asyncIter: () =>
        asyncIterFromEvents([
          { tag: LoreEventTag.COMPLETE, data: { status: 0 } },
        ]),
    });

    const result = await handler(
      makeIpcEvent(),
      makeArgs({ loreLibCall: "repositoryInstanceDelete" as never })
    );

    expect(result).toEqual({ status: 0, errorMessage: undefined });
  });

  // A distinct commandId, so this never-settling call does not hold "cmd-1".
  it("does not time out an unrelated non-cancellable call", async () => {
    vi.useFakeTimers();
    vi.mocked(lore).branchInfo = vi.fn().mockReturnValue({
      asyncIter: () => hangingAsyncIter(),
    });

    let settled = false;
    void handler(
      makeIpcEvent(),
      makeArgs({ commandId: "cmd-never-settles" })
    ).then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(
      INSTANCE_COMMAND_INACTIVITY_TIMEOUT_MS * 2
    );

    expect(settled).toBe(false);
  });

  it("refuses a repeat attempt against the same repository while the timed-out stream is still running", async () => {
    vi.useFakeTimers();
    const stream = controllableAsyncIter();
    vi.mocked(lore).repositoryInstanceDelete = vi.fn().mockReturnValue({
      asyncIter: () => stream.iter,
    });

    const first = handler(
      makeIpcEvent(),
      makeArgs({ loreLibCall: "repositoryInstanceDelete" as never })
    );
    await vi.advanceTimersByTimeAsync(INSTANCE_COMMAND_INACTIVITY_TIMEOUT_MS);
    await expect(first).resolves.toMatchObject({ status: 1 });

    const second = await handler(
      makeIpcEvent(),
      makeArgs({
        loreLibCall: "repositoryInstanceDelete" as never,
        commandId: "cmd-2",
      })
    );
    expect(second.status).toBe(1);
    expect(second.errorMessage).toContain("is still in progress");

    // Once the abandoned stream actually finishes, the repository is free again.
    stream.push({ tag: LoreEventTag.COMPLETE, data: { status: 0 } });
    stream.end();
    await vi.advanceTimersByTimeAsync(0);

    expect(evictVerifiedRootMock).toHaveBeenCalledWith(loadedRoot);

    const third = await handler(
      makeIpcEvent(),
      makeArgs({
        loreLibCall: "repositoryInstanceDelete" as never,
        commandId: "cmd-3",
      })
    );
    expect(third.errorMessage).not.toContain("is still in progress");
  });

  it("does not deliver a late event once the command has already timed out", async () => {
    vi.useFakeTimers();
    const stream = controllableAsyncIter();
    vi.mocked(lore).repositoryInstanceDelete = vi.fn().mockReturnValue({
      asyncIter: () => stream.iter,
    });
    const sender = makeSender();

    const result = handler(
      makeIpcEvent(sender),
      makeArgs({ loreLibCall: "repositoryInstanceDelete" as never })
    );
    await vi.advanceTimersByTimeAsync(INSTANCE_COMMAND_INACTIVITY_TIMEOUT_MS);
    await result;

    sender.send.mockClear();
    stream.push({
      tag: LoreEventTag.REPOSITORY_INSTANCE_DELETE_PROGRESS,
      data: { phase: 1 },
    });
    await vi.advanceTimersByTimeAsync(100);

    expect(sender.send).not.toHaveBeenCalled();
  });
});

// The ticket's hard constraint: stage, unstage, commit, merge, push and resolve
// must always run to completion. It holds because cancel() resolves a commandId
// through the worker manager's ownership map and only isCancellable calls ever
// reach a worker — so this pins the allowlist itself. The uncancellable set is
// derived from the REAL command list minus the cancellable reads, so a command
// added to LORE_COMMAND_NAMES or miscategorized in isCancellable fails here
// instead of slipping through a hand-picked subset.
describe("isCancellable — writes are never cancellable", () => {
  // Mirrors the switch in isCancellable. If this drifts from the
  // implementation, the derived list below flags the difference.
  const cancellableReads = new Set<string>([
    "repositoryClone",
    "repositoryList",
    "repositoryInfo",
    "fileDiff",
    "fileHistory",
    "revisionDiff",
    "branchList",
    // Read-only: computes the three-way diff and writes nothing.
    "branchDiff",
    "revisionHistory",
    "repositoryStatus",
  ]);

  // Every non-read command — stage, unstage, commit, sync, branchSwitch
  // (realizes the target branch into the working tree; cancelling mid-flight
  // would leave files half-switched), merge, push and the rest — must be
  // uncancellable.
  const writes = LORE_COMMAND_NAMES.filter(
    (name) => !cancellableReads.has(name)
  );

  it.each(writes)("keeps %s uncancellable", (loreLibCall) => {
    expect(
      isCancellable(
        makeArgs({ loreLibCall: loreLibCall as InvokeArguments["loreLibCall"] })
      )
    ).toBe(false);
  });

  // Guards the other direction too: a typo in the allowlist that silently
  // stopped routing reads to a worker would disable cancellation everywhere.
  it("keeps the cancellable reads cancellable", () => {
    for (const loreLibCall of cancellableReads) {
      expect(
        isCancellable(
          makeArgs({
            loreLibCall: loreLibCall as InvokeArguments["loreLibCall"],
          })
        )
      ).toBe(true);
    }
  });

  // Every repositoryStatus is cancellable, scan or not — the scan flag only
  // decides whether it gets a killable dedicated worker (usesDedicatedWorker).
  it("cancels a repositoryStatus whether or not it scans", () => {
    const status = (loreLibArgs: Record<string, unknown>) =>
      isCancellable(makeArgs({ loreLibCall: "repositoryStatus", loreLibArgs }));

    expect(status({ staged: true, scan: true })).toBe(true);
    expect(status({ staged: true, checkDirty: true })).toBe(true);
    expect(status({ count: true })).toBe(true);
  });
});

// The registration is what authorises CLEANUP_PARTIAL_CLONE later, so it has to
// happen before the clone writes anything and survive a failed attempt.
describe("initLoreIPC — clone target bookkeeping", () => {
  let handler: (
    event: IpcMainInvokeEvent,
    args: InvokeArguments
  ) => Promise<LoreInvokeResult>;
  let ipcMainOn: ReturnType<typeof vi.fn>;

  function cloneArgs(): InvokeArguments {
    return makeArgs({
      loreLibCall: "repositoryClone" as InvokeArguments["loreLibCall"],
      loreLibArgs: { repositoryUrl: "lores://host/org/repo" },
      repositoryPath: "/clones/repo",
      metadata: { cloneOwner: "owner-a" },
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(broadCastEventToViews).mockReturnValue(vi.fn());
    const ipcMain = { handle: vi.fn(), on: vi.fn() };
    ipcMainOn = ipcMain.on;
    initLoreIPC(
      ipcMain as unknown as Electron.IpcMain,
      () => [],
      getLoadedRoot
    );
    handler = ipcMain.handle.mock.calls[0][1];
  });

  it("scopes the clone owner to the view that sent the clone", async () => {
    runInWorkerMock.mockResolvedValue({ status: 0 });
    const sender = makeSender();

    await handler(makeIpcEvent(sender), cloneArgs());

    expect(scopedCloneOwnerMock).toHaveBeenCalledWith(sender.id, "owner-a");
  });

  it("registers the target before the clone runs", async () => {
    runInWorkerMock.mockImplementation(() => {
      expect(beginCloneAttemptMock).toHaveBeenCalledWith(
        "/clones/repo",
        "owner-a"
      );
      return Promise.resolve({ status: 0, errorMessage: undefined });
    });

    await handler(makeIpcEvent(), cloneArgs());

    expect(runInWorkerMock).toHaveBeenCalled();
  });

  it("releases the target once the clone succeeds", async () => {
    runInWorkerMock.mockResolvedValue({ status: 0, errorMessage: undefined });

    await handler(makeIpcEvent(), cloneArgs());

    expect(endCloneAttemptMock).toHaveBeenCalledWith(
      "/clones/repo",
      "owner-a",
      true
    );
  });

  it.each([
    ["fails", { status: 1, errorMessage: "dropped" }],
    ["is cancelled", { status: 0, cancelled: true }],
  ])("keeps cleanup authorised when the clone %s", async (_label, result) => {
    runInWorkerMock.mockResolvedValue(result);

    await handler(makeIpcEvent(), cloneArgs());

    expect(endCloneAttemptMock).toHaveBeenCalledWith(
      "/clones/repo",
      "owner-a",
      false
    );
  });

  it("never starts the worker when Stop arrives while main prepares the clone", async () => {
    let finishViewFile: (path: string) => void = () => {};
    writeViewFileMock.mockReturnValueOnce(
      new Promise<string>((resolve) => (finishViewFile = resolve))
    );
    const sender = makeSender();
    const done = handler(makeIpcEvent(sender), {
      ...cloneArgs(),
      viewRules: ["/Content/"],
    });
    await vi.waitFor(() => expect(writeViewFileMock).toHaveBeenCalled());

    const [channel, onCancel] = ipcMainOn.mock.calls[0];
    expect(channel).toBe(ipcEvent.LORE_INVOKE_CANCEL);
    onCancel({ sender }, "cmd-1");
    finishViewFile("/tmp/view-file");

    const result = await done;
    expect(runInWorkerMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({ cancelled: true });
    expect(result.status).not.toBe(0);
  });

  it("forgets a pre-dispatch Stop once its command has ended", async () => {
    let finishViewFile: (path: string) => void = () => {};
    writeViewFileMock.mockReturnValueOnce(
      new Promise<string>((resolve) => (finishViewFile = resolve))
    );
    const sender = makeSender();
    const first = handler(makeIpcEvent(sender), {
      ...cloneArgs(),
      viewRules: ["/Content/"],
    });
    await vi.waitFor(() => expect(writeViewFileMock).toHaveBeenCalled());
    ipcMainOn.mock.calls[0][1]({ sender }, "cmd-1");
    finishViewFile("/tmp/view-file");
    await first;

    runInWorkerMock.mockResolvedValue({ status: 0 });
    const result = await handler(makeIpcEvent(sender), cloneArgs());

    expect(runInWorkerMock).toHaveBeenCalledTimes(1);
    expect(result.status).toBe(0);
  });

  it("fails without running the clone when another request owns the target", async () => {
    beginCloneAttemptMock.mockReturnValueOnce("Another clone is busy");

    const result = await handler(makeIpcEvent(), cloneArgs());

    expect(runInWorkerMock).not.toHaveBeenCalled();
    expect(endCloneAttemptMock).not.toHaveBeenCalled();
    expect(result).toEqual({
      status: 1,
      errorMessage: "Another clone is busy",
    });
  });

  it("does not register a target for other commands", async () => {
    vi.mocked(lore).branchInfo = vi.fn().mockReturnValue({
      asyncIter: () =>
        asyncIterFromEvents([
          { tag: LoreEventTag.COMPLETE, data: { status: 0 } },
        ]),
    });

    await handler(makeIpcEvent(), makeArgs());

    expect(beginCloneAttemptMock).not.toHaveBeenCalled();
  });
});

describe("initLoreIPC — repository registry", () => {
  let handler: (
    event: IpcMainInvokeEvent,
    args: InvokeArguments
  ) => Promise<LoreInvokeResult>;

  const createArgs = () =>
    makeArgs({
      loreLibCall: "repositoryCreate" as InvokeArguments["loreLibCall"],
      loreLibArgs: { repositoryUrl: "lores://localhost/new" },
      repositoryPath: "/repos/new",
    });

  const cloneArgs = () =>
    makeArgs({
      loreLibCall: "repositoryClone" as InvokeArguments["loreLibCall"],
      loreLibArgs: { repositoryUrl: "lores://host/org/repo" },
      repositoryPath: "/clones/repo",
    });

  function completeWith(status: number) {
    vi.mocked(lore).repositoryCreate = vi.fn().mockReturnValue({
      asyncIter: () =>
        asyncIterFromEvents([{ tag: LoreEventTag.COMPLETE, data: { status } }]),
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(broadCastEventToViews).mockReturnValue(vi.fn());
    const ipcMain = { handle: vi.fn(), on: vi.fn() };
    initLoreIPC(
      ipcMain as unknown as Electron.IpcMain,
      () => [],
      getLoadedRoot
    );
    handler = ipcMain.handle.mock.calls[0][1];
  });

  it("reports a successful create with the parent capability it held", async () => {
    completeWith(0);
    await handler(makeIpcEvent(), createArgs());
    expect(admitAfterLoreSuccessMock).toHaveBeenCalledExactlyOnceWith(
      "repositoryCreate",
      "/repos/new",
      true
    );
  });

  // The handler swallows a throw from inside the command, so the order is
  // recorded and asserted afterwards.
  it("claims the parent capability before the create runs", async () => {
    let claimsWhenRun: unknown[][] = [];
    vi.mocked(lore).repositoryCreate = vi.fn().mockImplementation(() => {
      claimsWhenRun = [...claimParentCapabilityMock.mock.calls];
      return { asyncIter: () => asyncIterFromEvents([]) };
    });
    await handler(makeIpcEvent(), createArgs());
    expect(claimsWhenRun).toEqual([["/repos/new"]]);
  });

  it("claims the parent capability before the clone runs", async () => {
    let claimsWhenRun: unknown[][] = [];
    runInWorkerMock.mockImplementation(() => {
      claimsWhenRun = [...claimParentCapabilityMock.mock.calls];
      return Promise.resolve({ status: 0 });
    });
    await handler(makeIpcEvent(), cloneArgs());
    expect(claimsWhenRun).toEqual([["/clones/repo"]]);
  });

  it("does not claim a parent capability for other commands", async () => {
    vi.mocked(lore).branchInfo = vi.fn().mockReturnValue({
      asyncIter: () =>
        asyncIterFromEvents([
          { tag: LoreEventTag.COMPLETE, data: { status: 0 } },
        ]),
    });
    await handler(makeIpcEvent(), makeArgs());
    expect(claimParentCapabilityMock).not.toHaveBeenCalled();
    expect(admitAfterLoreSuccessMock).toHaveBeenCalledWith(
      "branchInfo",
      loadedRoot,
      false
    );
  });

  it("does not report a failed create", async () => {
    completeWith(1);
    await handler(makeIpcEvent(), createArgs());
    expect(admitAfterLoreSuccessMock).not.toHaveBeenCalled();
  });

  it("reports a successful clone with the parent capability it held", async () => {
    claimParentCapabilityMock.mockReturnValueOnce(true);
    runInWorkerMock.mockResolvedValue({ status: 0 });
    await handler(makeIpcEvent(), cloneArgs());
    expect(admitAfterLoreSuccessMock).toHaveBeenCalledExactlyOnceWith(
      "repositoryClone",
      "/clones/repo",
      true
    );
  });

  it.each([
    ["fails", { status: 1 }],
    ["is cancelled", { status: 0, cancelled: true }],
  ])("does not report a clone that %s", async (_label, result) => {
    runInWorkerMock.mockResolvedValue(result);
    await handler(makeIpcEvent(), cloneArgs());
    expect(admitAfterLoreSuccessMock).not.toHaveBeenCalled();
  });

  describe("a target no capability covers", () => {
    let confirm: ReturnType<typeof vi.fn>;

    function mountWithConfirm(answer: boolean | Error) {
      confirm = vi.fn(() =>
        answer instanceof Error
          ? Promise.reject(answer)
          : Promise.resolve(answer)
      );
      const ipcMain = { handle: vi.fn(), on: vi.fn() };
      initLoreIPC(
        ipcMain as unknown as Electron.IpcMain,
        () => [],
        getLoadedRoot,
        undefined,
        undefined,
        undefined,
        confirm
      );
      return ipcMain.handle.mock.calls[0][1] as typeof handler;
    }

    beforeEach(() => {
      claimParentCapabilityMock.mockReturnValueOnce(false);
      runInWorkerMock.mockResolvedValue({ status: 0 });
    });

    it("is refused before dispatch when there is no way to confirm it", async () => {
      const result = await handler(makeIpcEvent(), cloneArgs());

      expect(runInWorkerMock).not.toHaveBeenCalled();
      expect(result.status).toBe(1);
      expect(result.errorMessage).toContain("not in a folder chosen for it");
      expect(beginCloneAttemptMock).not.toHaveBeenCalled();
      expect(endCloneAttemptMock).not.toHaveBeenCalled();
      expect(admitAfterLoreSuccessMock).not.toHaveBeenCalled();
    });

    it("is refused before dispatch for a create too", async () => {
      const sdkCall = vi.fn();
      vi.mocked(lore).repositoryCreate = sdkCall;

      const result = await handler(makeIpcEvent(), createArgs());

      expect(sdkCall).not.toHaveBeenCalled();
      expect(result.status).toBe(1);
    });

    it.each([
      ["declines", false],
      ["dialog fails", new Error("window gone")],
    ])("is refused when the user %s", async (_label, answer) => {
      const result = await mountWithConfirm(answer)(
        makeIpcEvent(),
        cloneArgs()
      );

      expect(confirm).toHaveBeenCalledExactlyOnceWith("/clones/repo");
      expect(claimConfirmedTargetMock).not.toHaveBeenCalled();
      expect(beginCloneAttemptMock).not.toHaveBeenCalled();
      expect(runInWorkerMock).not.toHaveBeenCalled();
      expect(result.status).toBe(1);
    });

    // Against the real registry: a renderer-chosen cloneOwner must not keep
    // cleanup authority over a target the user declined.
    describe("with the real clone-target registry", () => {
      let actual: typeof CloneTargets;
      const ownedCloneArgs = (): InvokeArguments => ({
        ...cloneArgs(),
        metadata: { cloneOwner: "owner-a" },
      });

      beforeEach(async () => {
        actual = await vi.importActual("../fs/cloneTargets");
        beginCloneAttemptMock.mockImplementation(actual.beginCloneAttempt);
        endCloneAttemptMock.mockImplementation(actual.endCloneAttempt);
      });
      afterEach(() => {
        beginCloneAttemptMock.mockReset();
        endCloneAttemptMock.mockReset();
      });

      it("refuses cleanup of a target the user declined", async () => {
        await mountWithConfirm(false)(makeIpcEvent(), ownedCloneArgs());

        await expect(
          actual.deletePartialCloneTarget("/clones/repo", "owner-a")
        ).rejects.toThrow("no clone wrote to this path");
      });

      it("allows cleanup of an approved target whose clone failed", async () => {
        runInWorkerMock.mockResolvedValue({ status: 1 });

        await mountWithConfirm(true)(makeIpcEvent(), ownedCloneArgs());

        await expect(
          actual.deletePartialCloneTarget("/clones/repo", "owner-a")
        ).resolves.toBeUndefined();
      });
    });

    it("runs, and is registered, once the user approves it", async () => {
      await mountWithConfirm(true)(makeIpcEvent(), cloneArgs());

      expect(claimConfirmedTargetMock).toHaveBeenCalledWith("/clones/repo");
      expect(runInWorkerMock).toHaveBeenCalled();
      expect(admitAfterLoreSuccessMock).toHaveBeenCalledExactlyOnceWith(
        "repositoryClone",
        "/clones/repo",
        true
      );
    });

    it("is refused when the approved target is no longer a plain folder", async () => {
      claimConfirmedTargetMock.mockReturnValueOnce(false);

      await mountWithConfirm(true)(makeIpcEvent(), cloneArgs());

      expect(runInWorkerMock).not.toHaveBeenCalled();
    });

    it("needs no approval for main's own preview scratch clone", async () => {
      const scratch = await createScratchCloneDirectory();

      await mountWithConfirm(false)(
        makeIpcEvent(),
        makeArgs({
          loreLibCall: "repositoryClone" as InvokeArguments["loreLibCall"],
          loreLibArgs: { repositoryUrl: "lores://host/org/repo" },
          repositoryPath: scratch,
        })
      );

      expect(confirm).not.toHaveBeenCalled();
      expect(runInWorkerMock).toHaveBeenCalled();
    });
  });

  describe("repositoryInstanceMove target authorization", () => {
    const moveArgs = (targetPath = "/move/target") =>
      makeArgs({
        loreLibCall: "repositoryInstanceMove" as InvokeArguments["loreLibCall"],
        loreLibArgs: { targetPath },
      });

    function moveCompletesWith(status: number) {
      vi.mocked(lore).repositoryInstanceMove = vi.fn().mockReturnValue({
        asyncIter: () =>
          asyncIterFromEvents([
            { tag: LoreEventTag.COMPLETE, data: { status } },
          ]),
      });
    }

    it("claims the parent capability, keyed on the target, before the move runs", async () => {
      let claimsWhenRun: unknown[][] = [];
      vi.mocked(lore).repositoryInstanceMove = vi
        .fn()
        .mockImplementation(() => {
          claimsWhenRun = [...claimParentCapabilityMock.mock.calls];
          return { asyncIter: () => asyncIterFromEvents([]) };
        });
      await handler(makeIpcEvent(), moveArgs());
      expect(claimsWhenRun).toEqual([["/move/target"]]);
    });

    it("runs once the held parent capability covers the target", async () => {
      moveCompletesWith(0);
      const result = await handler(makeIpcEvent(), moveArgs());
      expect(result.status).toBe(0);
    });

    // The target appears while the capability is granted, the earliest point
    // a race with another process could land.
    it("refuses a capability-covered move once the target exists", async () => {
      const targetDir = mkdtempSync(path.join(tmpdir(), "move-target-"));
      rmSync(targetDir, { recursive: true, force: true });
      claimParentCapabilityMock.mockImplementationOnce(() => {
        mkdirSync(targetDir);
        return true;
      });
      const dispatched = vi.fn();
      vi.mocked(lore).repositoryInstanceMove = vi
        .fn()
        .mockImplementation(dispatched);

      try {
        const result = await handler(makeIpcEvent(), moveArgs(targetDir));

        expect(result.status).toBe(1);
        expect(result.errorMessage).toContain("now exists");
        expect(dispatched).not.toHaveBeenCalled();
      } finally {
        rmSync(targetDir, { recursive: true, force: true });
      }
    });

    it("calls onInstanceMoved with the source and target once the move succeeds", async () => {
      moveCompletesWith(0);
      const onInstanceMoved = vi.fn();
      const ipcMain = { handle: vi.fn(), on: vi.fn() };
      initLoreIPC(
        ipcMain as unknown as Electron.IpcMain,
        () => [],
        getLoadedRoot,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        onInstanceMoved
      );
      const moveHandler = ipcMain.handle.mock.calls[0][1] as typeof handler;

      const result = await moveHandler(makeIpcEvent(), moveArgs());

      expect(result.status).toBe(0);
      expect(onInstanceMoved).toHaveBeenCalledExactlyOnceWith(
        loadedRoot,
        "/move/target",
        expect.any(Function),
        expect.any(AbortSignal),
        expect.any(String)
      );
      expect(onInstanceMoved.mock.calls[0][2]()).toBe(true);
    });

    it("tells onInstanceMoved the source is no longer loaded when another repository was opened first", async () => {
      moveCompletesWith(0);
      const onInstanceMoved = vi.fn();
      const ipcMain = { handle: vi.fn(), on: vi.fn() };
      const loadedRootChanges = vi
        .fn()
        .mockReturnValueOnce(loadedRoot)
        .mockReturnValue("/another/repository");
      initLoreIPC(
        ipcMain as unknown as Electron.IpcMain,
        () => [],
        loadedRootChanges,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        onInstanceMoved
      );
      const moveHandler = ipcMain.handle.mock.calls[0][1] as typeof handler;

      const result = await moveHandler(makeIpcEvent(), moveArgs());

      expect(result.status).toBe(0);
      expect(onInstanceMoved).toHaveBeenCalledExactlyOnceWith(
        loadedRoot,
        "/move/target",
        expect.any(Function),
        expect.any(AbortSignal),
        expect.any(String)
      );
      expect(onInstanceMoved.mock.calls[0][2]()).toBe(false);
    });

    it("aborts the signal handed to onInstanceMoved at the deadline", async () => {
      vi.useFakeTimers();
      try {
        moveCompletesWith(0);
        let received: AbortSignal | undefined;
        let started!: () => void;
        const startedPromise = new Promise<void>((resolve) => {
          started = resolve;
        });
        const onInstanceMoved = vi.fn(
          (_s: string, _t: string, _l: () => boolean, signal?: AbortSignal) => {
            received = signal;
            started();
            return new Promise<void>(() => {});
          }
        );
        const ipcMain = { handle: vi.fn(), on: vi.fn() };
        initLoreIPC(
          ipcMain as unknown as Electron.IpcMain,
          () => [],
          getLoadedRoot,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          onInstanceMoved
        );
        const moveHandler = ipcMain.handle.mock.calls[0][1] as typeof handler;

        const result = moveHandler(makeIpcEvent(), moveArgs());
        await startedPromise;
        await vi.advanceTimersByTimeAsync(INSTANCE_LIFECYCLE_TIMEOUT_MS - 1);
        expect(received?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);

        expect(received?.aborted).toBe(true);
        await expect(result).resolves.toMatchObject({ status: 1 });
      } finally {
        vi.useRealTimers();
      }
    });

    it("bounds a hung onInstanceMoved and reports failure", async () => {
      vi.useFakeTimers();
      try {
        moveCompletesWith(0);
        const onInstanceMoved = vi.fn().mockReturnValue(new Promise(() => {}));
        const ipcMain = { handle: vi.fn(), on: vi.fn() };
        initLoreIPC(
          ipcMain as unknown as Electron.IpcMain,
          () => [],
          getLoadedRoot,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          onInstanceMoved
        );
        const moveHandler = ipcMain.handle.mock.calls[0][1] as typeof handler;

        const result = moveHandler(makeIpcEvent(), moveArgs());
        await vi.waitFor(() => expect(onInstanceMoved).toHaveBeenCalled());
        await vi.advanceTimersByTimeAsync(INSTANCE_LIFECYCLE_TIMEOUT_MS);

        await expect(result).resolves.toMatchObject({
          status: 1,
          errorMessage: expect.stringContaining("lifecycle update"),
        });
        __resetOwnLoreActivityForTests();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it("clears the deadline timer when onInstanceMoved finishes early", async () => {
      vi.useFakeTimers();
      try {
        moveCompletesWith(0);
        let finish!: () => void;
        const onInstanceMoved = vi.fn().mockReturnValue(
          new Promise<void>((resolve) => {
            finish = resolve;
          })
        );
        const ipcMain = { handle: vi.fn(), on: vi.fn() };
        initLoreIPC(
          ipcMain as unknown as Electron.IpcMain,
          () => [],
          getLoadedRoot,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          onInstanceMoved
        );
        const moveHandler = ipcMain.handle.mock.calls[0][1] as typeof handler;

        const result = moveHandler(makeIpcEvent(), moveArgs());
        await vi.waitFor(() => expect(onInstanceMoved).toHaveBeenCalled());
        finish();

        await expect(result).resolves.toMatchObject({ status: 0 });
        __resetOwnLoreActivityForTests();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it("logs a late rejection after the deadline without changing the result", async () => {
      vi.useFakeTimers();
      try {
        moveCompletesWith(0);
        let fail!: (error: Error) => void;
        const onInstanceMoved = vi.fn().mockReturnValue(
          new Promise<void>((_, reject) => {
            fail = reject;
          })
        );
        const ipcMain = { handle: vi.fn(), on: vi.fn() };
        initLoreIPC(
          ipcMain as unknown as Electron.IpcMain,
          () => [],
          getLoadedRoot,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          onInstanceMoved
        );
        const moveHandler = ipcMain.handle.mock.calls[0][1] as typeof handler;

        const result = moveHandler(makeIpcEvent(), moveArgs());
        await vi.waitFor(() => expect(onInstanceMoved).toHaveBeenCalled());
        await vi.advanceTimersByTimeAsync(INSTANCE_LIFECYCLE_TIMEOUT_MS);
        const settled = await result;
        expect(settled).toMatchObject({ status: 1 });

        vi.mocked(log.error).mockClear();
        fail(new Error("late failure"));
        await vi.advanceTimersByTimeAsync(0);

        expect(log.error).toHaveBeenCalledWith(
          expect.stringContaining("failed late"),
          expect.any(Error)
        );
        expect(settled).toMatchObject({ status: 1 });
      } finally {
        vi.useRealTimers();
      }
    });

    it("bounds a hung onInstanceDeleted and reports failure", async () => {
      vi.useFakeTimers();
      try {
        vi.mocked(lore).repositoryInstanceDelete = vi.fn().mockReturnValue({
          asyncIter: () =>
            asyncIterFromEvents([
              { tag: LoreEventTag.COMPLETE, data: { status: 0 } },
            ]),
        });
        const confirmDelete = vi.fn().mockResolvedValue(true);
        const onInstanceDeleted = vi
          .fn()
          .mockReturnValue(new Promise(() => {}));
        const ipcMain = { handle: vi.fn(), on: vi.fn() };
        initLoreIPC(
          ipcMain as unknown as Electron.IpcMain,
          () => [],
          getLoadedRoot,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          confirmDelete,
          undefined,
          undefined,
          onInstanceDeleted
        );
        const deleteHandler = ipcMain.handle.mock.calls[0][1] as typeof handler;

        const result = deleteHandler(
          makeIpcEvent(),
          makeArgs({
            loreLibCall:
              "repositoryInstanceDelete" as InvokeArguments["loreLibCall"],
          })
        );
        await vi.waitFor(() => expect(onInstanceDeleted).toHaveBeenCalled());
        await vi.advanceTimersByTimeAsync(INSTANCE_LIFECYCLE_TIMEOUT_MS);

        await expect(result).resolves.toMatchObject({
          status: 1,
          errorMessage: expect.stringContaining("lifecycle update"),
        });
        __resetOwnLoreActivityForTests();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not call onInstanceMoved when the move fails", async () => {
      moveCompletesWith(1);
      const onInstanceMoved = vi.fn();
      const ipcMain = { handle: vi.fn(), on: vi.fn() };
      initLoreIPC(
        ipcMain as unknown as Electron.IpcMain,
        () => [],
        getLoadedRoot,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        onInstanceMoved
      );
      const moveHandler = ipcMain.handle.mock.calls[0][1] as typeof handler;

      await moveHandler(makeIpcEvent(), moveArgs());

      expect(onInstanceMoved).not.toHaveBeenCalled();
    });

    it("reports failure when onInstanceMoved throws after a successful move", async () => {
      moveCompletesWith(0);
      const onInstanceMoved = vi.fn().mockRejectedValue(new Error("boom"));
      const ipcMain = { handle: vi.fn(), on: vi.fn() };
      initLoreIPC(
        ipcMain as unknown as Electron.IpcMain,
        () => [],
        getLoadedRoot,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        onInstanceMoved
      );
      const moveHandler = ipcMain.handle.mock.calls[0][1] as typeof handler;

      const result = await moveHandler(makeIpcEvent(), moveArgs());

      expect(result.status).toBe(1);
      expect(result.errorMessage).toContain("lifecycle update");
    });

    it("is refused before dispatch when no capability covers it and there is no way to confirm it", async () => {
      claimParentCapabilityMock.mockReturnValueOnce(false);
      const sdkCall = vi.fn();
      vi.mocked(lore).repositoryInstanceMove = sdkCall;

      const result = await handler(makeIpcEvent(), moveArgs());

      expect(sdkCall).not.toHaveBeenCalled();
      expect(result.status).toBe(1);
      expect(result.errorMessage).toContain("was not confirmed");
    });

    it.each([
      ["declines", false],
      ["dialog fails", new Error("window gone")],
    ])("is refused when the user %s", async (_label, answer) => {
      claimParentCapabilityMock.mockReturnValueOnce(false);
      const confirm = vi.fn(() =>
        answer instanceof Error
          ? Promise.reject(answer)
          : Promise.resolve(answer)
      );
      const ipcMain = { handle: vi.fn(), on: vi.fn() };
      initLoreIPC(
        ipcMain as unknown as Electron.IpcMain,
        () => [],
        getLoadedRoot,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        confirm
      );
      const confirmHandler = ipcMain.handle.mock.calls[0][1] as typeof handler;

      const result = await confirmHandler(makeIpcEvent(), moveArgs());

      expect(confirm).toHaveBeenCalledExactlyOnceWith(
        loadedRoot,
        "/move/target"
      );
      expect(claimConfirmedTargetMock).not.toHaveBeenCalled();
      expect(result.status).toBe(1);
    });

    it("runs once the user approves an unclaimed target", async () => {
      claimParentCapabilityMock.mockReturnValueOnce(false);
      moveCompletesWith(0);
      const confirm = vi.fn().mockResolvedValue(true);
      const ipcMain = { handle: vi.fn(), on: vi.fn() };
      initLoreIPC(
        ipcMain as unknown as Electron.IpcMain,
        () => [],
        getLoadedRoot,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        confirm
      );
      const confirmHandler = ipcMain.handle.mock.calls[0][1] as typeof handler;

      const result = await confirmHandler(makeIpcEvent(), moveArgs());

      expect(claimConfirmedTargetMock).toHaveBeenCalledWith("/move/target");
      expect(result.status).toBe(0);
    });

    it("is refused when the approved target is no longer a plain folder", async () => {
      claimParentCapabilityMock.mockReturnValueOnce(false);
      claimConfirmedTargetMock.mockReturnValueOnce(false);
      const sdkCall = vi.fn();
      vi.mocked(lore).repositoryInstanceMove = sdkCall;
      const confirm = vi.fn().mockResolvedValue(true);
      const ipcMain = { handle: vi.fn(), on: vi.fn() };
      initLoreIPC(
        ipcMain as unknown as Electron.IpcMain,
        () => [],
        getLoadedRoot,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        confirm
      );
      const confirmHandler = ipcMain.handle.mock.calls[0][1] as typeof handler;

      const result = await confirmHandler(makeIpcEvent(), moveArgs());

      expect(sdkCall).not.toHaveBeenCalled();
      expect(result.status).toBe(1);
    });

    // The policy gate's absence check ran before the dialog opened.
    it("refuses an approved target that now exists on disk", async () => {
      const raceTargetDir = mkdtempSync(path.join(tmpdir(), "lore-move-race-"));
      const raceTarget = path.join(raceTargetDir, "new-target");
      claimParentCapabilityMock.mockReturnValueOnce(false);
      const sdkCall = vi.fn();
      vi.mocked(lore).repositoryInstanceMove = sdkCall;
      let resolveConfirm: ((answer: boolean) => void) | undefined;
      const confirm = vi.fn(
        () => new Promise<boolean>((resolve) => (resolveConfirm = resolve))
      );
      const ipcMain = { handle: vi.fn(), on: vi.fn() };
      initLoreIPC(
        ipcMain as unknown as Electron.IpcMain,
        () => [],
        getLoadedRoot,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        confirm
      );
      const confirmHandler = ipcMain.handle.mock.calls[0][1] as typeof handler;

      try {
        const result = confirmHandler(makeIpcEvent(), moveArgs(raceTarget));
        await vi.waitFor(() => expect(confirm).toHaveBeenCalled());
        mkdirSync(raceTarget); // appears while the dialog is open
        resolveConfirm?.(true);

        const resolved = await result;
        expect(sdkCall).not.toHaveBeenCalled();
        expect(resolved.status).toBe(1);
        expect(resolved.errorMessage).toContain("now exists");
      } finally {
        rmSync(raceTargetDir, { recursive: true, force: true });
      }
    });
  });

  describe("repositoryInstanceDelete confirmation", () => {
    const deleteArgs = () =>
      makeArgs({
        loreLibCall:
          "repositoryInstanceDelete" as InvokeArguments["loreLibCall"],
        loreLibArgs: {},
      });

    function mountWithDeleteConfirm(answer: boolean | Error) {
      const confirm = vi.fn(() =>
        answer instanceof Error
          ? Promise.reject(answer)
          : Promise.resolve(answer)
      );
      const ipcMain = { handle: vi.fn(), on: vi.fn() };
      initLoreIPC(
        ipcMain as unknown as Electron.IpcMain,
        () => [],
        getLoadedRoot,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        confirm
      );
      return {
        confirm,
        handler: ipcMain.handle.mock.calls[0][1] as typeof handler,
      };
    }

    it("is refused before dispatch when there is no way to confirm it", async () => {
      const sdkCall = vi.fn();
      vi.mocked(lore).repositoryInstanceDelete = sdkCall;

      const result = await handler(makeIpcEvent(), deleteArgs());

      expect(sdkCall).not.toHaveBeenCalled();
      expect(result.status).toBe(1);
      expect(result.errorMessage).toContain("was not confirmed");
    });

    it.each([
      ["declines", false],
      ["dialog fails", new Error("window gone")],
    ])("is refused when the user %s", async (_label, answer) => {
      const { confirm, handler: confirmHandler } =
        mountWithDeleteConfirm(answer);

      const result = await confirmHandler(makeIpcEvent(), deleteArgs());

      expect(confirm).toHaveBeenCalledExactlyOnceWith(loadedRoot);
      expect(result.status).toBe(1);
    });

    it("runs once the user confirms the delete", async () => {
      vi.mocked(lore).repositoryInstanceDelete = vi.fn().mockReturnValue({
        asyncIter: () =>
          asyncIterFromEvents([
            { tag: LoreEventTag.COMPLETE, data: { status: 0 } },
          ]),
      });
      const { handler: confirmHandler } = mountWithDeleteConfirm(true);

      const result = await confirmHandler(makeIpcEvent(), deleteArgs());

      expect(result.status).toBe(0);
    });

    it("calls onInstanceDeleted once the delete succeeds", async () => {
      vi.mocked(lore).repositoryInstanceDelete = vi.fn().mockReturnValue({
        asyncIter: () =>
          asyncIterFromEvents([
            { tag: LoreEventTag.COMPLETE, data: { status: 0 } },
          ]),
      });
      const onInstanceDeleted = vi.fn();
      const ipcMain = { handle: vi.fn(), on: vi.fn() };
      initLoreIPC(
        ipcMain as unknown as Electron.IpcMain,
        () => [],
        getLoadedRoot,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        vi.fn().mockResolvedValue(true),
        undefined,
        undefined,
        onInstanceDeleted
      );
      const confirmHandler = ipcMain.handle.mock.calls[0][1] as typeof handler;

      const result = await confirmHandler(makeIpcEvent(), deleteArgs());

      expect(result.status).toBe(0);
      expect(onInstanceDeleted).toHaveBeenCalledExactlyOnceWith(
        loadedRoot,
        true,
        expect.any(String)
      );
    });

    it("tells onInstanceDeleted the source is no longer loaded when another repository was opened first", async () => {
      vi.mocked(lore).repositoryInstanceDelete = vi.fn().mockReturnValue({
        asyncIter: () =>
          asyncIterFromEvents([
            { tag: LoreEventTag.COMPLETE, data: { status: 0 } },
          ]),
      });
      const onInstanceDeleted = vi.fn();
      const ipcMain = { handle: vi.fn(), on: vi.fn() };
      const loadedRootChanges = vi
        .fn()
        .mockReturnValueOnce(loadedRoot)
        .mockReturnValue("/another/repository");
      initLoreIPC(
        ipcMain as unknown as Electron.IpcMain,
        () => [],
        loadedRootChanges,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        vi.fn().mockResolvedValue(true),
        undefined,
        undefined,
        onInstanceDeleted
      );
      const confirmHandler = ipcMain.handle.mock.calls[0][1] as typeof handler;

      const result = await confirmHandler(makeIpcEvent(), deleteArgs());

      expect(result.status).toBe(0);
      expect(onInstanceDeleted).toHaveBeenCalledExactlyOnceWith(
        loadedRoot,
        false,
        expect.any(String)
      );
    });

    it("does not call onInstanceDeleted when the delete fails", async () => {
      vi.mocked(lore).repositoryInstanceDelete = vi.fn().mockReturnValue({
        asyncIter: () =>
          asyncIterFromEvents([
            { tag: LoreEventTag.COMPLETE, data: { status: 1 } },
          ]),
      });
      const onInstanceDeleted = vi.fn();
      const ipcMain = { handle: vi.fn(), on: vi.fn() };
      initLoreIPC(
        ipcMain as unknown as Electron.IpcMain,
        () => [],
        getLoadedRoot,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        vi.fn().mockResolvedValue(true),
        undefined,
        undefined,
        onInstanceDeleted
      );
      const confirmHandler = ipcMain.handle.mock.calls[0][1] as typeof handler;

      await confirmHandler(makeIpcEvent(), deleteArgs());

      expect(onInstanceDeleted).not.toHaveBeenCalled();
    });

    // Delete's renderer thunk uses resolveOnComplete (awaitLoreInvoke.ts), so
    // it resolves off this streamed event rather than the reply.
    it("patches the streamed COMPLETE event's status when onInstanceDeleted throws", async () => {
      vi.mocked(lore).repositoryInstanceDelete = vi.fn().mockReturnValue({
        asyncIter: () =>
          asyncIterFromEvents([
            { tag: LoreEventTag.COMPLETE, data: { status: 0 } },
          ]),
      });
      const onInstanceDeleted = vi.fn().mockRejectedValue(new Error("boom"));
      const ipcMain = { handle: vi.fn(), on: vi.fn() };
      initLoreIPC(
        ipcMain as unknown as Electron.IpcMain,
        () => [],
        getLoadedRoot,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        vi.fn().mockResolvedValue(true),
        undefined,
        undefined,
        onInstanceDeleted
      );
      const confirmHandler = ipcMain.handle.mock.calls[0][1] as typeof handler;
      const sender = makeSender();

      const result = await confirmHandler(makeIpcEvent(sender), deleteArgs());

      expect(result.status).toBe(1);
      expect(sender.send).toHaveBeenCalledWith(
        ipcEvent.LORE_EVENT,
        expect.objectContaining({
          events: [{ tag: LoreEventTag.COMPLETE, data: { status: 1 } }],
        })
      );
    });

    it("keeps the reservation busy until onInstanceDeleted settles", async () => {
      vi.mocked(lore).repositoryInstanceDelete = vi.fn().mockReturnValue({
        asyncIter: () =>
          asyncIterFromEvents([
            { tag: LoreEventTag.COMPLETE, data: { status: 0 } },
          ]),
      });
      let resolveLifecycle: (() => void) | undefined;
      const onInstanceDeleted = vi.fn(
        () => new Promise<void>((resolve) => (resolveLifecycle = resolve))
      );
      const ipcMain = { handle: vi.fn(), on: vi.fn() };
      initLoreIPC(
        ipcMain as unknown as Electron.IpcMain,
        () => [],
        getLoadedRoot,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        vi.fn().mockResolvedValue(true),
        undefined,
        undefined,
        onInstanceDeleted
      );
      const confirmHandler = ipcMain.handle.mock.calls[0][1] as typeof handler;

      const first = confirmHandler(makeIpcEvent(), deleteArgs());
      await vi.waitFor(() => expect(onInstanceDeleted).toHaveBeenCalled());

      try {
        const second = await confirmHandler(
          makeIpcEvent(),
          makeArgs({
            loreLibCall:
              "repositoryInstanceDelete" as InvokeArguments["loreLibCall"],
            loreLibArgs: {},
            commandId: "cmd-2",
          })
        );
        expect(second.status).toBe(1);
        expect(second.errorMessage).toContain("is still in progress");
      } finally {
        resolveLifecycle?.();
        await first;
      }
    });

    it("refuses a second concurrent delete instead of showing its own dialog", async () => {
      let resolveConfirm: ((answer: boolean) => void) | undefined;
      const confirm = vi.fn(
        () => new Promise<boolean>((resolve) => (resolveConfirm = resolve))
      );
      const ipcMain = { handle: vi.fn(), on: vi.fn() };
      initLoreIPC(
        ipcMain as unknown as Electron.IpcMain,
        () => [],
        getLoadedRoot,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        confirm
      );
      const confirmHandler = ipcMain.handle.mock.calls[0][1] as typeof handler;

      const first = confirmHandler(makeIpcEvent(), deleteArgs());
      await Promise.resolve(); // let the first call reach the confirm await

      try {
        const second = await confirmHandler(
          makeIpcEvent(),
          makeArgs({
            loreLibCall:
              "repositoryInstanceDelete" as InvokeArguments["loreLibCall"],
            loreLibArgs: {},
            commandId: "cmd-2",
          })
        );

        expect(confirm).toHaveBeenCalledTimes(1);
        expect(second.status).toBe(1);
        expect(second.errorMessage).toContain("is still in progress");
      } finally {
        // Unblocks `first` even if an assertion threw, or "cmd-1" stays claimed.
        resolveConfirm?.(false);
        await first;
      }
    });

    it("releases the reservation when the confirmed delete throws before dispatch completes", async () => {
      vi.mocked(lore).repositoryInstanceDelete = vi.fn(() => {
        throw new Error("boom");
      });
      const { handler: confirmHandler } = mountWithDeleteConfirm(true);

      const first = await confirmHandler(makeIpcEvent(), deleteArgs());
      expect(first.status).toBe(1);

      vi.mocked(lore).repositoryInstanceDelete = vi.fn().mockReturnValue({
        asyncIter: () =>
          asyncIterFromEvents([
            { tag: LoreEventTag.COMPLETE, data: { status: 0 } },
          ]),
      });
      const second = await confirmHandler(
        makeIpcEvent(),
        makeArgs({
          loreLibCall:
            "repositoryInstanceDelete" as InvokeArguments["loreLibCall"],
          loreLibArgs: {},
          commandId: "cmd-2",
        })
      );

      expect(second.errorMessage ?? "").not.toContain("is still in progress");
      expect(second.status).toBe(0);
    });

    it("does not let a refused-as-busy call release the first call's reservation", async () => {
      let resolveConfirm: ((answer: boolean) => void) | undefined;
      const confirm = vi.fn(
        () => new Promise<boolean>((resolve) => (resolveConfirm = resolve))
      );
      const ipcMain = { handle: vi.fn(), on: vi.fn() };
      initLoreIPC(
        ipcMain as unknown as Electron.IpcMain,
        () => [],
        getLoadedRoot,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        confirm
      );
      const confirmHandler = ipcMain.handle.mock.calls[0][1] as typeof handler;

      const first = confirmHandler(makeIpcEvent(), deleteArgs());
      await Promise.resolve(); // let the first call reach the confirm await

      try {
        const second = await confirmHandler(
          makeIpcEvent(),
          makeArgs({
            loreLibCall:
              "repositoryInstanceDelete" as InvokeArguments["loreLibCall"],
            loreLibArgs: {},
            commandId: "cmd-2",
          })
        );
        expect(second.errorMessage).toContain("is still in progress");

        const third = await confirmHandler(
          makeIpcEvent(),
          makeArgs({
            loreLibCall:
              "repositoryInstanceDelete" as InvokeArguments["loreLibCall"],
            loreLibArgs: {},
            commandId: "cmd-3",
          })
        );
        expect(third.errorMessage).toContain("is still in progress");
        expect(confirm).toHaveBeenCalledTimes(1);
      } finally {
        resolveConfirm?.(false);
        await first;
      }
    });
  });

  it("neither runs nor reports a clone refused for a busy target", async () => {
    beginCloneAttemptMock.mockReturnValueOnce("Another clone is busy");
    const result = await handler(makeIpcEvent(), cloneArgs());
    expect(result.errorMessage).toBe("Another clone is busy");
    expect(runInWorkerMock).not.toHaveBeenCalled();
    expect(endCloneAttemptMock).not.toHaveBeenCalled();
    expect(admitAfterLoreSuccessMock).not.toHaveBeenCalled();
  });

  it("registers the clone target only after its target is authorized", async () => {
    let claimsWhenRegistered: unknown[][] = [];
    beginCloneAttemptMock.mockImplementationOnce(() => {
      claimsWhenRegistered = [...claimParentCapabilityMock.mock.calls];
      return undefined;
    });
    await handler(makeIpcEvent(), cloneArgs());
    expect(claimsWhenRegistered).toEqual([["/clones/repo"]]);
  });
});

// The policy strips these before anything happens, so they must be absent from
// everything downstream of it: the LORE_INVOKE broadcast (which every view
// receives, console included), the SDK's global args and the worker's copy of
// the invoke.
describe("initLoreIPC — untrusted global args", () => {
  let broadcastFn: ReturnType<typeof vi.fn>;
  let handler: (
    event: IpcMainInvokeEvent,
    args: InvokeArguments
  ) => Promise<LoreInvokeResult>;

  const untrusted = () =>
    ({
      workingDirectory: "/tmp/elsewhere",
      trustRemote: true,
      identityToken: "id-token-secret",
      accessToken: "access-token-secret",
      correlationId: "renderer-forged-id",
      offline: true,
    }) as unknown as InvokeArguments["loreGlobalArgs"];

  const broadcastGlobals = (): unknown =>
    broadcastFn.mock.calls.find(
      ([channel]) => channel === ipcEvent.LORE_INVOKE
    )?.[1].loreGlobalArgs;

  beforeEach(() => {
    vi.clearAllMocks();
    broadcastFn = vi.fn();
    vi.mocked(broadCastEventToViews).mockReturnValue(broadcastFn);
    const ipcMain = { handle: vi.fn(), on: vi.fn() };
    initLoreIPC(
      ipcMain as unknown as Electron.IpcMain,
      () => [],
      getLoadedRoot
    );
    handler = ipcMain.handle.mock.calls[0][1];
  });

  it("keeps them out of the LORE_INVOKE broadcast and the SDK call", async () => {
    vi.mocked(lore).branchInfo = vi.fn().mockReturnValue({
      asyncIter: () => asyncIterFromEvents([]),
    });

    await handler(makeIpcEvent(), makeArgs({ loreGlobalArgs: untrusted() }));

    expect(broadcastGlobals()).toEqual({ offline: true });
    // correlationId is main's own, never the renderer's forged one.
    expect(vi.mocked(lore).branchInfo.mock.calls[0][0]).toEqual({
      offline: true,
      repositoryPath: loadedRoot,
      correlationId: expect.stringMatching(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
      ),
    });
  });

  it("keeps them out of a worker-routed invoke", async () => {
    runInWorkerMock.mockResolvedValue({ status: 0 });

    await handler(
      makeIpcEvent(),
      makeArgs({
        loreLibCall: "repositoryList" as InvokeArguments["loreLibCall"],
        repositoryPath: "",
        loreGlobalArgs: untrusted(),
      })
    );

    expect(runInWorkerMock.mock.calls[0][0].loreGlobalArgs).toEqual({
      offline: true,
    });
    expect(broadcastGlobals()).toEqual({ offline: true });
  });
});

// The renderer names both the command and the repository, and plugins share
// its window.api — so these pin the gate that stops a compromised caller
// running a command against a repository main never opened, or aiming a path
// outside it. Every refusal must leave the call unstarted: no broadcast, no
// command tracking, no clone registration, no dispatch.
describe("initLoreIPC — command and repository gate", () => {
  let broadcastFn: ReturnType<typeof vi.fn>;
  let onCommandStart: ReturnType<typeof vi.fn>;
  let otherRepo: string;
  let plainDir: string;

  function mount(getRoot: () => string = getLoadedRoot) {
    const ipcMain = { handle: vi.fn(), on: vi.fn() };
    initLoreIPC(
      ipcMain as unknown as Electron.IpcMain,
      () => [],
      getRoot,
      onCommandStart
    );
    return ipcMain.handle.mock.calls[0][1] as (
      event: IpcMainInvokeEvent,
      args: InvokeArguments
    ) => Promise<LoreInvokeResult>;
  }

  function completes() {
    return vi.fn().mockReturnValue({
      asyncIter: () =>
        asyncIterFromEvents([
          { tag: LoreEventTag.COMPLETE, data: { status: 0 } },
        ]),
    });
  }

  function expectNothingStarted(sdkCall?: ReturnType<typeof vi.fn>) {
    if (sdkCall) expect(sdkCall).not.toHaveBeenCalled();
    expect(runInWorkerMock).not.toHaveBeenCalled();
    expect(broadcastFn).not.toHaveBeenCalled();
    expect(onCommandStart).not.toHaveBeenCalled();
    expect(beginCloneAttemptMock).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining("Refused lore invoke")
    );
  }

  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks resets call tracking, not a member a prior test assigned
    // directly onto the shared mock — without this, e.g. repositoryStatus set
    // by one test leaks into the next and changes what the SDK fallback sees.
    for (const name of [
      "fileStage",
      "branchInfo",
      "fileDiff",
      "storageOpen",
      "repositoryStatus",
    ] as const) {
      delete vi.mocked(lore)[name];
    }
    broadcastFn = vi.fn();
    onCommandStart = vi.fn();
    vi.mocked(broadCastEventToViews).mockReturnValue(broadcastFn);
    runInWorkerMock.mockResolvedValue({ status: 0 });
    otherRepo = mkdtempSync(path.join(tmpdir(), "lore-other-repo-"));
    mkdirSync(path.join(otherRepo, ".lore"));
    plainDir = mkdtempSync(path.join(tmpdir(), "lore-not-a-repo-"));
  });

  afterEach(() => {
    rmSync(otherRepo, { recursive: true, force: true });
    rmSync(plainDir, { recursive: true, force: true });
  });

  describe("repository-pinned commands", () => {
    it("refuses one naming another repository, starting nothing", async () => {
      const sdkCall = completes();
      vi.mocked(lore).fileStage = sdkCall;

      await expect(
        mount()(
          makeIpcEvent(),
          makeArgs({
            loreLibCall: "fileStage" as InvokeArguments["loreLibCall"],
            repositoryPath: otherRepo,
            loreLibArgs: { paths: ["a.txt"] },
          })
        )
      ).rejects.toThrow("fileStage: repository is not the one loaded");

      expectNothingStarted(sdkCall);
    });

    it("refuses a worker-routed one naming another repository", async () => {
      await expect(
        mount()(
          makeIpcEvent(),
          makeArgs({
            loreLibCall: "branchList" as InvokeArguments["loreLibCall"],
            repositoryPath: otherRepo,
          })
        )
      ).rejects.toThrow("branchList: repository is not the one loaded");

      expectNothingStarted();
    });

    it("refuses one naming no repository", async () => {
      const sdkCall = completes();
      vi.mocked(lore).branchInfo = sdkCall;

      await expect(
        mount()(makeIpcEvent(), makeArgs({ repositoryPath: "" }))
      ).rejects.toThrow("branchInfo: repository is not the one loaded");

      expectNothingStarted(sdkCall);
    });

    it("refuses one when main has no repository loaded", async () => {
      const sdkCall = completes();
      vi.mocked(lore).fileStage = sdkCall;

      await expect(
        mount(() => "")(
          makeIpcEvent(),
          makeArgs({
            loreLibCall: "fileStage" as InvokeArguments["loreLibCall"],
            loreLibArgs: { paths: ["a.txt"] },
          })
        )
      ).rejects.toThrow("fileStage: no repository is loaded");

      expectNothingStarted(sdkCall);
    });

    it("hands the SDK the loaded root when the caller names it", async () => {
      const sdkCall = completes();
      vi.mocked(lore).branchInfo = sdkCall;

      await mount()(makeIpcEvent(), makeArgs());

      expect(sdkCall.mock.calls[0][0].repositoryPath).toBe(loadedRoot);
    });

    // Main's CLI startup path is stored raw, so the compare must not depend on
    // both sides being spelled the same.
    it("hands the SDK the loaded root when the caller spells it differently", async () => {
      const sdkCall = completes();
      vi.mocked(lore).branchInfo = sdkCall;

      await mount()(
        makeIpcEvent(),
        makeArgs({ repositoryPath: `${loadedRoot}${path.sep}.` })
      );

      expect(sdkCall.mock.calls[0][0].repositoryPath).toBe(loadedRoot);
    });

    it("hands the worker the loaded root too", async () => {
      await mount()(
        makeIpcEvent(),
        makeArgs({
          loreLibCall: "branchList" as InvokeArguments["loreLibCall"],
          repositoryPath: `${loadedRoot}${path.sep}`,
        })
      );

      expect(runInWorkerMock).toHaveBeenCalledTimes(1);
      expect(runInWorkerMock.mock.calls[0][0].repositoryPath).toBe(loadedRoot);
    });

    it("refuses a path argument that leaves the loaded root, starting nothing", async () => {
      const sdkCall = completes();
      vi.mocked(lore).fileStage = sdkCall;

      await expect(
        mount()(
          makeIpcEvent(),
          makeArgs({
            loreLibCall: "fileStage" as InvokeArguments["loreLibCall"],
            loreLibArgs: { paths: ["../escape.txt"] },
          })
        )
      ).rejects.toThrow("fileStage:");

      expectNothingStarted(sdkCall);
    });

    // fileDiff is pinned AND worker-routed (isCancellable), which the
    // in-process fileStage case above cannot reach: the refusal has to land
    // before runInWorker, or the escaping path is handed to a process that
    // outlives the rejected invoke.
    it.each([
      ["a traversal segment", "../escape.txt"],
      ["an absolute path outside the root", "/etc/passwd"],
    ])(
      "refuses a worker-routed command whose path argument is %s, starting nothing",
      async (_label, candidate) => {
        const sdkCall = completes();
        vi.mocked(lore).fileDiff = sdkCall;

        await expect(
          mount()(
            makeIpcEvent(),
            makeArgs({
              loreLibCall: "fileDiff" as InvokeArguments["loreLibCall"],
              loreLibArgs: { paths: [candidate] },
            })
          )
        ).rejects.toThrow("fileDiff:");

        expectNothingStarted(sdkCall);
      }
    );
  });

  describe("pinned-or-remote commands", () => {
    const remoteStore = {
      inMemory: true,
      hasRemoteConfig: true,
      remoteConfig: { remoteUrl: "lores://server.example/team/game" },
    };

    it("refuses a no-root storageOpen to a non-Lore URL, starting nothing", async () => {
      const sdkCall = completes();
      vi.mocked(lore).storageOpen = sdkCall;

      await expect(
        mount()(
          makeIpcEvent(),
          makeArgs({
            loreLibCall: "storageOpen" as InvokeArguments["loreLibCall"],
            repositoryPath: "",
            loreLibArgs: {
              ...remoteStore,
              remoteConfig: { remoteUrl: "https://169.254.169.254/" },
            },
          })
        )
      ).rejects.toThrow(/may only open an in-memory store bound to a remote/);

      expectNothingStarted(sdkCall);
    });

    it("dispatches a no-root remote storageOpen without skipVerify", async () => {
      const sdkCall = completes();
      vi.mocked(lore).storageOpen = sdkCall;

      await mount(() => "")(
        makeIpcEvent(),
        makeArgs({
          loreLibCall: "storageOpen" as InvokeArguments["loreLibCall"],
          repositoryPath: "",
          loreLibArgs: { ...remoteStore, skipVerify: true },
        })
      );

      const dispatched = [
        ...sdkCall.mock.calls.map((call) => call[1]),
        ...runInWorkerMock.mock.calls.map(
          (call) => (call[0] as InvokeArguments).loreLibArgs
        ),
      ];
      expect(dispatched).toEqual([remoteStore]);
    });
  });

  describe("handle ownership", () => {
    const call = (name: string, loreLibArgs: unknown): InvokeArguments =>
      makeArgs({
        commandId: `cmd-${name}-${nextViewId++}`,
        loreLibCall: name as InvokeArguments["loreLibCall"],
        repositoryPath: "",
        loreLibArgs,
      });

    const opens = (tag: LoreEventTag, handleId: number) =>
      vi.fn().mockReturnValue({
        asyncIter: () =>
          asyncIterFromEvents([
            { tag, data: { handleId } },
            { tag: LoreEventTag.COMPLETE, data: { status: 0 } },
          ]),
      });

    const remoteStore = {
      inMemory: true,
      hasRemoteConfig: true,
      remoteConfig: { remoteUrl: "lores://server.example/team/game" },
    };

    it.each([
      ["storageClose", { handle: { handleId: 41 } }],
      ["storageGet", { handle: { handleId: 41 }, items: [] }],
      ["revisionTreeLoad", { store: { handleId: 41 }, repository: "r" }],
      ["revisionTreeListChildren", { handle: { handleId: 41 } }],
      ["revisionTreeClose", { handle: { handleId: 41 } }],
      ["revisionTreeNodeInfo", { handle: { handleId: 41 }, nodeId: 1 }],
      ["revisionTreeResolvePath", { handle: { handleId: 41 }, path: "a" }],
      ["storageClose", {}],
    ])("refuses %s on a handle its caller did not open", async (name, a) => {
      const sdkCall = completes();
      (vi.mocked(lore) as unknown as Record<string, unknown>)[name] = sdkCall;

      await expect(mount()(makeIpcEvent(), call(name, a))).rejects.toThrow(
        "Invalid lore handle"
      );

      expectNothingStarted(sdkCall);
      delete (vi.mocked(lore) as unknown as Record<string, unknown>)[name];
    });

    it("serves the caller that opened a store and refuses another", async () => {
      vi.mocked(lore).storageOpen = opens(LoreEventTag.STORAGE_OPENED, 77);
      const handler = mount(() => "");
      const owner = makeIpcEvent();

      await handler(owner, call("storageOpen", remoteStore));

      const get = completes();
      vi.mocked(lore).storageGet = get;
      await handler(owner, call("storageGet", { handle: { handleId: 77 } }));
      expect(get).toHaveBeenCalledTimes(1);

      await expect(
        handler(
          makeIpcEvent(),
          call("storageGet", { handle: { handleId: 77 } })
        )
      ).rejects.toThrow("Invalid lore handle");
      expect(get).toHaveBeenCalledTimes(1);
      delete vi.mocked(lore).storageGet;
    });

    it("does not let a store handle stand in for a tree handle", async () => {
      vi.mocked(lore).storageOpen = opens(LoreEventTag.STORAGE_OPENED, 78);
      const handler = mount(() => "");
      const owner = makeIpcEvent();
      await handler(owner, call("storageOpen", remoteStore));

      await expect(
        handler(
          owner,
          call("revisionTreeListChildren", { handle: { handleId: 78 } })
        )
      ).rejects.toThrow("Invalid lore handle");
    });

    it("closes a handle whose document navigated before the open event", async () => {
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => (release = resolve));
      vi.mocked(lore).storageOpen = vi.fn().mockReturnValue({
        asyncIter: async function* () {
          await gate;
          yield { tag: LoreEventTag.STORAGE_OPENED, data: { handleId: 88 } };
          yield { tag: LoreEventTag.COMPLETE, data: { status: 0 } };
        },
      });
      const close = completes();
      vi.mocked(lore).storageClose = close;
      const handler = mount(() => "");
      const listeners: Record<string, () => void> = {};
      const owner = makeIpcEvent();
      Object.assign(owner.sender, {
        once: (e: string, l: () => void) => void (listeners[e] = l),
        on: (e: string, l: () => void) => void (listeners[e] = l),
      });

      const pending = handler(owner, call("storageOpen", remoteStore));
      await vi.waitFor(() => expect(listeners["did-navigate"]).toBeDefined());
      listeners["did-navigate"]();
      release();
      await pending;

      await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
      expect(close.mock.calls[0][1]).toEqual({ handle: { handleId: 88 } });
      await expect(
        handler(owner, call("storageGet", { handle: { handleId: 88 } }))
      ).rejects.toThrow("Invalid lore handle");
      delete vi.mocked(lore).storageClose;
    });

    it("holds the quit drain while a storageOpen has not returned a handle", async () => {
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => (release = resolve));
      vi.mocked(lore).storageOpen = vi.fn().mockReturnValue({
        asyncIter: async function* () {
          await gate;
          yield { tag: LoreEventTag.COMPLETE, data: { status: 0 } };
        },
      });
      const handler = mount(() => "");
      const pending = handler(makeIpcEvent(), call("storageOpen", remoteStore));
      await expect(drainHandleClosesWithin(20)).resolves.toBe(false);
      release();
      await pending;
      await expect(drainHandleClosesWithin(1000)).resolves.toBe(true);
    });

    it("holds the quit drain while an explicit storageClose is running", async () => {
      vi.mocked(lore).storageOpen = opens(LoreEventTag.STORAGE_OPENED, 92);
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => (release = resolve));
      vi.mocked(lore).storageClose = vi.fn().mockReturnValue({
        asyncIter: async function* () {
          await gate;
          yield { tag: LoreEventTag.COMPLETE, data: { status: 0 } };
        },
      });
      const handler = mount(() => "");
      const owner = makeIpcEvent();
      await handler(owner, call("storageOpen", remoteStore));
      const pending = handler(
        owner,
        call("storageClose", { handle: { handleId: 92 } })
      );
      await expect(drainHandleClosesWithin(20)).resolves.toBe(false);
      release();
      await pending;
      await expect(drainHandleClosesWithin(1000)).resolves.toBe(true);
      delete vi.mocked(lore).storageClose;
    });

    it("revokes handles and refuses new handle calls at shutdown entry with the window alive", async () => {
      vi.mocked(lore).storageOpen = opens(LoreEventTag.STORAGE_OPENED, 93);
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => (release = resolve));
      vi.mocked(lore).storageGet = vi.fn().mockReturnValue({
        asyncIter: async function* () {
          await gate;
          yield { tag: LoreEventTag.COMPLETE, data: { status: 0 } };
        },
      });
      const close = completes();
      vi.mocked(lore).storageClose = close;
      const handler = mount(() => "");
      const owner = makeIpcEvent();
      await handler(owner, call("storageOpen", remoteStore));
      const read = handler(
        owner,
        call("storageGet", { handle: { handleId: 93 } })
      );
      await vi.waitFor(() =>
        expect(vi.mocked(lore).storageGet).toHaveBeenCalled()
      );

      beginHandleShutdown();
      await expect(drainHandleClosesWithin(20)).resolves.toBe(false);
      expect(close).not.toHaveBeenCalled();
      await expect(
        handler(owner, call("storageOpen", remoteStore))
      ).rejects.toThrow("Invalid lore handle");

      release();
      await read;
      await expect(drainHandleClosesWithin(1000)).resolves.toBe(true);
      expect(close).toHaveBeenCalledTimes(1);
      delete vi.mocked(lore).storageClose;
      delete vi.mocked(lore).storageGet;
    });

    it("closes an issued handle when its document navigates", async () => {
      vi.mocked(lore).storageOpen = opens(LoreEventTag.STORAGE_OPENED, 90);
      const close = completes();
      vi.mocked(lore).storageClose = close;
      const handler = mount(() => "");
      const listeners: Record<string, () => void> = {};
      const owner = makeIpcEvent();
      Object.assign(owner.sender, {
        once: (e: string, l: () => void) => void (listeners[e] = l),
        on: (e: string, l: () => void) => void (listeners[e] = l),
      });
      await handler(owner, call("storageOpen", remoteStore));
      expect(close).not.toHaveBeenCalled();

      listeners["did-navigate"]();

      await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
      expect(close.mock.calls[0][1]).toEqual({ handle: { handleId: 90 } });
      delete vi.mocked(lore).storageClose;
    });

    it("keeps the quit drain pending while a teardown close is held open", async () => {
      vi.mocked(lore).storageOpen = opens(LoreEventTag.STORAGE_OPENED, 98);
      let release: () => void = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      const close = vi.fn().mockReturnValue({
        asyncIter: async function* () {
          await held;
          yield { tag: LoreEventTag.COMPLETE, data: { status: 0 } };
        },
      });
      vi.mocked(lore).storageClose = close;
      const handler = mount(() => "");
      const listeners: Record<string, () => void> = {};
      const owner = makeIpcEvent();
      Object.assign(owner.sender, {
        once: (e: string, l: () => void) => void (listeners[e] = l),
        on: (e: string, l: () => void) => void (listeners[e] = l),
      });
      await handler(owner, call("storageOpen", remoteStore));
      listeners["did-navigate"]();
      await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));

      await expect(drainHandleClosesWithin(10)).resolves.toBe(false);
      release();
      await expect(drainHandleClosesWithin(1000)).resolves.toBe(true);
      delete vi.mocked(lore).storageClose;
    });

    it("keeps the quit drain pending while a storageOpen stream is held open", async () => {
      let release: () => void = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      vi.mocked(lore).storageOpen = vi.fn().mockReturnValue({
        asyncIter: async function* () {
          await held;
          yield { tag: LoreEventTag.COMPLETE, data: { status: 0 } };
        },
      });
      const handler = mount(() => "");
      const pending = handler(makeIpcEvent(), call("storageOpen", remoteStore));
      await vi.waitFor(() =>
        expect(vi.mocked(lore).storageOpen).toHaveBeenCalled()
      );

      await expect(drainHandleClosesWithin(20)).resolves.toBe(false);
      release();
      await pending;
      await expect(drainHandleClosesWithin(1000)).resolves.toBe(true);
    });

    it("keeps the quit drain pending while an explicit storageClose is held open", async () => {
      vi.mocked(lore).storageOpen = opens(LoreEventTag.STORAGE_OPENED, 97);
      let release: () => void = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      const close = vi.fn().mockReturnValue({
        asyncIter: async function* () {
          await held;
          yield { tag: LoreEventTag.COMPLETE, data: { status: 0 } };
        },
      });
      vi.mocked(lore).storageClose = close;
      const handler = mount(() => "");
      const owner = makeIpcEvent();
      await handler(owner, call("storageOpen", remoteStore));
      const closing = handler(
        owner,
        call("storageClose", { handle: { handleId: 97 } })
      );
      await vi.waitFor(() => expect(close).toHaveBeenCalled());

      await expect(drainHandleClosesWithin(20)).resolves.toBe(false);
      release();
      await closing;
      await expect(drainHandleClosesWithin(1000)).resolves.toBe(true);
      delete vi.mocked(lore).storageClose;
    });

    it("keeps the quit drain pending while a close waits behind an active read", async () => {
      vi.mocked(lore).storageOpen = opens(LoreEventTag.STORAGE_OPENED, 99);
      let finishGet: () => void = () => {};
      const gate = new Promise<void>((resolve) => (finishGet = resolve));
      vi.mocked(lore).storageGet = vi.fn().mockReturnValue({
        asyncIter: async function* () {
          await gate;
          yield { tag: LoreEventTag.COMPLETE, data: { status: 0 } };
        },
      });
      const close = completes();
      vi.mocked(lore).storageClose = close;
      const handler = mount(() => "");
      const listeners: Record<string, () => void> = {};
      const owner = makeIpcEvent();
      Object.assign(owner.sender, {
        once: (e: string, l: () => void) => void (listeners[e] = l),
        on: (e: string, l: () => void) => void (listeners[e] = l),
      });
      await handler(owner, call("storageOpen", remoteStore));
      const read = handler(
        owner,
        call("storageGet", { handle: { handleId: 99 } })
      );
      await vi.waitFor(() =>
        expect(vi.mocked(lore).storageGet).toHaveBeenCalled()
      );
      listeners["did-navigate"]();
      expect(close).not.toHaveBeenCalled();

      await expect(drainHandleClosesWithin(20)).resolves.toBe(false);

      finishGet();
      await read;
      await expect(drainHandleClosesWithin(1000)).resolves.toBe(true);
      expect(close).toHaveBeenCalledTimes(1);
      delete vi.mocked(lore).storageClose;
      delete vi.mocked(lore).storageGet;
    });

    it("closes a handle whose explicit close failed after teardown", async () => {
      vi.mocked(lore).storageOpen = opens(LoreEventTag.STORAGE_OPENED, 91);
      let finishClose: () => void = () => {};
      const gate = new Promise<void>((resolve) => (finishClose = resolve));
      const close = vi
        .fn()
        .mockReturnValueOnce({
          asyncIter: async function* () {
            await gate;
            yield { tag: LoreEventTag.COMPLETE, data: { status: 1 } };
          },
        })
        .mockReturnValue({
          asyncIter: () =>
            asyncIterFromEvents([
              { tag: LoreEventTag.COMPLETE, data: { status: 0 } },
            ]),
        });
      vi.mocked(lore).storageClose = close;
      const handler = mount(() => "");
      const listeners: Record<string, () => void> = {};
      const owner = makeIpcEvent();
      Object.assign(owner.sender, {
        once: (e: string, l: () => void) => void (listeners[e] = l),
        on: (e: string, l: () => void) => void (listeners[e] = l),
      });
      await handler(owner, call("storageOpen", remoteStore));

      const explicit = handler(
        owner,
        call("storageClose", { handle: { handleId: 91 } })
      );
      await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
      listeners["did-navigate"]();
      expect(close).toHaveBeenCalledTimes(1);
      finishClose();
      await explicit;

      await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(2));
      expect(close.mock.calls[1][1]).toEqual({ handle: { handleId: 91 } });
      delete vi.mocked(lore).storageClose;
    });

    it("holds storageClose until an in-flight storageGet settles", async () => {
      vi.mocked(lore).storageOpen = opens(LoreEventTag.STORAGE_OPENED, 94);
      let finishGet: () => void = () => {};
      const gate = new Promise<void>((resolve) => (finishGet = resolve));
      vi.mocked(lore).storageGet = vi.fn().mockReturnValue({
        asyncIter: async function* () {
          await gate;
          yield { tag: LoreEventTag.COMPLETE, data: { status: 0 } };
        },
      });
      const close = completes();
      vi.mocked(lore).storageClose = close;
      const handler = mount(() => "");
      const listeners: Record<string, () => void> = {};
      const owner = makeIpcEvent();
      Object.assign(owner.sender, {
        once: (e: string, l: () => void) => void (listeners[e] = l),
        on: (e: string, l: () => void) => void (listeners[e] = l),
      });
      await handler(owner, call("storageOpen", remoteStore));
      const read = handler(
        owner,
        call("storageGet", { handle: { handleId: 94 } })
      );
      await vi.waitFor(() =>
        expect(vi.mocked(lore).storageGet).toHaveBeenCalled()
      );

      listeners["did-navigate"]();
      await new Promise((r) => setTimeout(r, 10));
      expect(close).not.toHaveBeenCalled();

      finishGet();
      await read;
      await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
      delete vi.mocked(lore).storageClose;
      delete vi.mocked(lore).storageGet;
    });

    it("refuses storageClose while a tree loaded from the store is open", async () => {
      vi.mocked(lore).storageOpen = opens(LoreEventTag.STORAGE_OPENED, 95);
      vi.mocked(lore).revisionTreeLoad = opens(
        LoreEventTag.REVISION_TREE_LOADED,
        96
      );
      const close = completes();
      vi.mocked(lore).storageClose = close;
      const handler = mount(() => "");
      const owner = makeIpcEvent();
      await handler(owner, call("storageOpen", remoteStore));
      await handler(
        owner,
        call("revisionTreeLoad", { store: { handleId: 95 } })
      );

      await expect(
        handler(owner, call("storageClose", { handle: { handleId: 95 } }))
      ).rejects.toThrow("Invalid lore handle");
      expect(close).not.toHaveBeenCalled();
      delete vi.mocked(lore).storageClose;
      delete vi.mocked(lore).revisionTreeLoad;
    });

    it("refuses storageClose when a pending load produces a tree while it waits", async () => {
      vi.mocked(lore).storageOpen = opens(LoreEventTag.STORAGE_OPENED, 97);
      let finishLoad: () => void = () => {};
      const gate = new Promise<void>((resolve) => (finishLoad = resolve));
      vi.mocked(lore).revisionTreeLoad = vi.fn().mockReturnValue({
        asyncIter: async function* () {
          await gate;
          yield {
            tag: LoreEventTag.REVISION_TREE_LOADED,
            data: { handleId: 98 },
          };
          yield { tag: LoreEventTag.COMPLETE, data: { status: 0 } };
        },
      });
      const close = completes();
      vi.mocked(lore).storageClose = close;
      const handler = mount(() => "");
      const owner = makeIpcEvent();
      await handler(owner, call("storageOpen", remoteStore));
      const load = handler(
        owner,
        call("revisionTreeLoad", { store: { handleId: 97 } })
      );
      await vi.waitFor(() =>
        expect(vi.mocked(lore).revisionTreeLoad).toHaveBeenCalled()
      );
      const closing = handler(
        owner,
        call("storageClose", { handle: { handleId: 97 } })
      );
      const refusal = expect(closing).rejects.toThrow("Invalid lore handle");

      finishLoad();
      await load;
      await refusal;
      expect(close).not.toHaveBeenCalled();
      delete vi.mocked(lore).storageClose;
      delete vi.mocked(lore).revisionTreeLoad;
    });

    it("refuses a second close of a handle already closing", async () => {
      vi.mocked(lore).storageOpen = opens(LoreEventTag.STORAGE_OPENED, 93);
      let finishClose: () => void = () => {};
      const gate = new Promise<void>((resolve) => (finishClose = resolve));
      const close = vi.fn().mockReturnValue({
        asyncIter: async function* () {
          await gate;
          yield { tag: LoreEventTag.COMPLETE, data: { status: 0 } };
        },
      });
      vi.mocked(lore).storageClose = close;
      const handler = mount(() => "");
      const owner = makeIpcEvent();
      await handler(owner, call("storageOpen", remoteStore));

      const first = handler(
        owner,
        call("storageClose", { handle: { handleId: 93 } })
      );
      await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
      await expect(
        handler(owner, call("storageClose", { handle: { handleId: 93 } }))
      ).rejects.toThrow("Invalid lore handle");
      finishClose();
      await first;
      expect(close).toHaveBeenCalledTimes(1);
      delete vi.mocked(lore).storageClose;
    });

    it("refuses a command whose document navigated while it was prepared", async () => {
      vi.mocked(lore).storageOpen = opens(LoreEventTag.STORAGE_OPENED, 92);
      vi.mocked(lore).storageClose = completes();
      const get = completes();
      vi.mocked(lore).storageGet = get;
      const handler = mount(() => "");
      const listeners: Record<string, () => void> = {};
      const owner = makeIpcEvent();
      Object.assign(owner.sender, {
        once: (e: string, l: () => void) => void (listeners[e] = l),
        on: (e: string, l: () => void) => void (listeners[e] = l),
      });
      await handler(owner, call("storageOpen", remoteStore));
      writeViewFileMock.mockImplementationOnce(async () => {
        listeners["did-navigate"]();
        return "/tmp/lore-desktop-view-files/x.view";
      });

      const result = await handler(owner, {
        ...call("storageGet", { handle: { handleId: 92 }, items: [] }),
        viewRules: ["/Engine"],
      });

      expect(result.status).toBe(1);
      expect(log.warn).toHaveBeenCalledWith(
        expect.stringContaining("lost its handle before dispatch")
      );
      expect(get).not.toHaveBeenCalled();
      expect(runInWorkerMock).not.toHaveBeenCalled();
      delete vi.mocked(lore).storageClose;
      delete vi.mocked(lore).storageGet;
    });

    it("forgets a handle once it is closed", async () => {
      vi.mocked(lore).storageOpen = opens(LoreEventTag.STORAGE_OPENED, 79);
      vi.mocked(lore).storageClose = completes();
      const handler = mount(() => "");
      const owner = makeIpcEvent();
      await handler(owner, call("storageOpen", remoteStore));
      await handler(owner, call("storageClose", { handle: { handleId: 79 } }));

      await expect(
        handler(owner, call("storageClose", { handle: { handleId: 79 } }))
      ).rejects.toThrow("Invalid lore handle");
      delete vi.mocked(lore).storageClose;
    });
  });

  describe("renderer-targeted reads", () => {
    it("lets one run with no repository named and none loaded", async () => {
      await mount(() => "")(
        makeIpcEvent(),
        makeArgs({
          loreLibCall: "repositoryList" as InvokeArguments["loreLibCall"],
          repositoryPath: "",
          loreLibArgs: { url: "lores://host" },
        })
      );

      expect(runInWorkerMock.mock.calls[0][0].repositoryPath).toBe("");
    });

    it("lets one read a marked repository main has not loaded", async () => {
      await mount()(
        makeIpcEvent(),
        makeArgs({
          loreLibCall: "repositoryStatus" as InvokeArguments["loreLibCall"],
          repositoryPath: otherRepo,
          loreLibArgs: { staged: true, scan: false },
        })
      );

      expect(runInWorkerMock.mock.calls[0][0].repositoryPath).toBe(otherRepo);
    });

    // The delete dialog's uncommitted-work warning.
    it("lets the delete dialog scan a marked repository main has not loaded", async () => {
      await mount()(
        makeIpcEvent(),
        makeArgs({
          loreLibCall: "repositoryStatus" as InvokeArguments["loreLibCall"],
          repositoryPath: otherRepo,
          loreLibArgs: { staged: true, scan: true },
        })
      );

      expect(runInWorkerMock.mock.calls[0][0]).toMatchObject({
        repositoryPath: otherRepo,
        loreLibArgs: { staged: true, scan: true },
      });
    });

    it.each(["checkDirty", "reset"])(
      "refuses %s against a repository main has not loaded",
      async (flag) => {
        await expect(
          mount()(
            makeIpcEvent(),
            makeArgs({
              loreLibCall: "repositoryStatus" as InvokeArguments["loreLibCall"],
              repositoryPath: otherRepo,
              loreLibArgs: { [flag]: true },
            })
          )
        ).rejects.toThrow("state-persisting flags");

        expectNothingStarted();
      }
    );

    // A renderer-targeted read names its own repository, but the paths that
    // SCOPE it are still confined to the root main loaded — and `scan` walks
    // the filesystem under each one, so an unconfined path is a walk of any
    // directory on the machine reported back to the caller. This is the last
    // lane: worker-routed and renderer-targeted at once.
    it.each([
      ["a traversal segment", "Sub/../../escape"],
      ["an absolute path outside the root", "/etc"],
    ])(
      "refuses a scoped read whose paths contain %s, starting nothing",
      async (_label, candidate) => {
        const sdkCall = completes();
        vi.mocked(lore).repositoryStatus = sdkCall;

        await expect(
          mount()(
            makeIpcEvent(),
            makeArgs({
              loreLibCall: "repositoryStatus" as InvokeArguments["loreLibCall"],
              repositoryPath: loadedRoot,
              loreLibArgs: { staged: true, scan: true, paths: [candidate] },
            })
          )
        ).rejects.toThrow("repositoryStatus:");

        expectNothingStarted(sdkCall);
      }
    );

    it.each<[string, () => string, string]>([
      [
        "a folder with no repository marker",
        () => plainDir,
        "not a repository",
      ],
      ["a relative path", () => "repo", "invalid repository path"],
      [
        "a traversal segment",
        () => `${otherRepo}${path.sep}..${path.sep}${path.basename(otherRepo)}`,
        "invalid repository path",
      ],
    ])("refuses %s", async (_label, candidate, refusal) => {
      // Only the markerless-folder case reaches the SDK fallback; the other
      // two are refused on path shape first. A clean non-zero status, not a
      // missing mock (which would throw and read as inconclusive, not refused).
      vi.mocked(lore).repositoryStatus = vi.fn().mockReturnValue({
        asyncIter: () =>
          asyncIterFromEvents([
            { tag: LoreEventTag.COMPLETE, data: { status: 1 } },
          ]),
      });

      await expect(
        mount()(
          makeIpcEvent(),
          makeArgs({
            loreLibCall: "repositoryStatus" as InvokeArguments["loreLibCall"],
            repositoryPath: candidate(),
          })
        )
      ).rejects.toThrow(`repositoryStatus: ${refusal}`);

      expectNothingStarted();
    });

    // A virtualized repository's metadata lives outside the workspace, so it
    // has no on-disk marker; the SDK check is the fallback (loreInvokePolicy.ts).
    it("lets one read a markerless folder the SDK recognizes as a repository", async () => {
      vi.mocked(lore).repositoryStatus = completes();

      await mount()(
        makeIpcEvent(),
        makeArgs({
          loreLibCall: "repositoryStatus" as InvokeArguments["loreLibCall"],
          repositoryPath: plainDir,
          loreLibArgs: { staged: true, scan: false },
        })
      );

      expect(runInWorkerMock.mock.calls[0][0].repositoryPath).toBe(plainDir);
    });
  });

  // There is no repository at the target yet to check; its shape and capability
  // are covered in loreInvokePolicy.test.ts and the repository registry block.
  describe("target-creating commands", () => {
    it("leaves repositoryClone's target alone", async () => {
      await mount()(
        makeIpcEvent(),
        makeArgs({
          loreLibCall: "repositoryClone" as InvokeArguments["loreLibCall"],
          repositoryPath: "/clones/new-repo",
          loreLibArgs: { repositoryUrl: "lores://host/org/repo" },
        })
      );

      expect(runInWorkerMock.mock.calls[0][0].repositoryPath).toBe(
        "/clones/new-repo"
      );
    });

    it("leaves repositoryCreate's target alone, with or without a repository loaded", async () => {
      const sdkCall = completes();
      vi.mocked(lore).repositoryCreate = sdkCall;

      for (const getRoot of [getLoadedRoot, () => ""]) {
        await mount(getRoot)(
          makeIpcEvent(),
          makeArgs({
            loreLibCall: "repositoryCreate" as InvokeArguments["loreLibCall"],
            repositoryPath: "/new/repo",
            loreLibArgs: { repositoryUrl: "" },
          })
        );
      }

      expect(sdkCall.mock.calls[0][0].repositoryPath).toBe("/new/repo");
      expect(sdkCall.mock.calls[1][0].repositoryPath).toBe("/new/repo");
    });
  });

  // One accepted call per path mode in PATH_ARG_SCHEMA, through the real
  // handler: the confinement is only binding if what the SDK ends up holding
  // is the path that was checked. `repository` fields are rewritten to the
  // checked absolute path (lorelib would otherwise resolve a relative one
  // against the PROCESS cwd), `repositoryRelative` ones are checked and handed
  // on verbatim (an absolute path would change which mount they select), and a
  // `temp` destination is rewritten into main's temp directory.
  describe("accepted path arguments", () => {
    let tmpRoot: string;

    beforeEach(() => {
      tmpRoot = createTmpFilesDir(loadedRoot);
    });

    afterEach(() => {
      void removeTmpFilesDir();
      rmSync(tmpRoot, { recursive: true, force: true });
    });

    it("rewrites a repository path argument to the absolute path it checked", async () => {
      const sdkCall = completes();
      vi.mocked(lore).fileStage = sdkCall;

      await mount()(
        makeIpcEvent(),
        makeArgs({
          loreLibCall: "fileStage" as InvokeArguments["loreLibCall"],
          loreLibArgs: { paths: ["SourceArt/Hero/SM_Hero.glb"] },
        })
      );

      expect(sdkCall.mock.calls[0][1].paths).toEqual([
        path.join(loadedRoot, "SourceArt", "Hero", "SM_Hero.glb"),
      ]);
    });

    // Every repositoryStatus runs in a worker, scoped or not.
    it("scoped status: hands the worker the absolute paths it checked", async () => {
      const sdkCall = completes();
      vi.mocked(lore).repositoryStatus = sdkCall;
      runInWorkerMock.mockResolvedValue({ status: 0, errorMessage: undefined });

      await mount()(
        makeIpcEvent(),
        makeArgs({
          loreLibCall: "repositoryStatus" as InvokeArguments["loreLibCall"],
          repositoryPath: loadedRoot,
          loreLibArgs: { staged: true, paths: ["perf-many/f1.txt"] },
        })
      );

      expect(runInWorkerMock.mock.calls[0][0].loreLibArgs).toEqual({
        staged: true,
        paths: [path.join(loadedRoot, "perf-many", "f1.txt")],
      });
      expect(sdkCall).not.toHaveBeenCalled();
    });

    it("hands a repository-relative path argument on unchanged", async () => {
      const sdkCall = completes();
      vi.mocked(lore).branchInfo = sdkCall;

      await mount()(
        makeIpcEvent(),
        makeArgs({ loreLibArgs: { link: "Mounts/Art" } })
      );

      expect(sdkCall.mock.calls[0][1].link).toBe("Mounts/Art");
    });

    it("rewrites a write destination into main's temp directory", async () => {
      const sdkCall = completes();
      vi.mocked(lore).fileWrite = sdkCall;

      await mount()(
        makeIpcEvent(),
        makeArgs({
          loreLibCall: "fileWrite" as InvokeArguments["loreLibCall"],
          loreLibArgs: { path: "Art/SM_Hero.glb", output: "SM_Hero.glb" },
        })
      );

      expect(sdkCall.mock.calls[0][1]).toMatchObject({
        path: path.join(loadedRoot, "Art", "SM_Hero.glb"),
        output: path.join(tmpRoot, "SM_Hero.glb"),
      });
    });
  });
});

// Renderer never controls `view`, `prefetch` or `sharedStorePath` directly —
// only `viewRules` (via writeViewFile) can set `view`.
describe("initLoreIPC — view-file plumbing", () => {
  let handler: (
    event: IpcMainInvokeEvent,
    args: InvokeArguments
  ) => Promise<LoreInvokeResult>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(broadCastEventToViews).mockReturnValue(vi.fn());
    writeViewFileMock.mockResolvedValue("/tmp/lore-desktop-view-files/x.view");
    vi.mocked(lore).branchInfo = vi.fn().mockReturnValue({
      asyncIter: () =>
        asyncIterFromEvents([
          { tag: LoreEventTag.COMPLETE, data: { status: 0 } },
        ]),
    });

    const ipcMain = { handle: vi.fn(), on: vi.fn() };
    initLoreIPC(
      ipcMain as unknown as Electron.IpcMain,
      () => [],
      getLoadedRoot
    );
    handler = ipcMain.handle.mock.calls[0][1];
  });

  it("strips a renderer-supplied view, prefetch and sharedStorePath", async () => {
    const sdkCall = vi.mocked(lore).branchInfo as ReturnType<typeof vi.fn>;

    await handler(
      makeIpcEvent(),
      makeArgs({
        loreLibArgs: {
          view: "/renderer/supplied/path",
          prefetch: "evil",
          sharedStorePath: "/also/evil",
          keep: "this",
        },
      })
    );

    expect(sdkCall.mock.calls[0][1]).toEqual({ keep: "this" });
  });

  it("does not call writeViewFile when viewRules is absent", async () => {
    await handler(makeIpcEvent(), makeArgs());
    expect(writeViewFileMock).not.toHaveBeenCalled();
  });

  it("writes an empty view file for an explicit empty viewRules array — this means zero rules (Everything), not 'leave the view alone'", async () => {
    await handler(makeIpcEvent(), makeArgs({ viewRules: [] }));
    expect(writeViewFileMock).toHaveBeenCalledWith([]);
  });

  it("writes viewRules and forwards the resulting path as `view`", async () => {
    const sdkCall = vi.mocked(lore).branchInfo as ReturnType<typeof vi.fn>;
    writeViewFileMock.mockResolvedValue("/tmp/lore-desktop-view-files/y.view");

    await handler(
      makeIpcEvent(),
      makeArgs({ viewRules: ["/Engine", "!/Engine/Source"] })
    );

    expect(writeViewFileMock).toHaveBeenCalledWith([
      "/Engine",
      "!/Engine/Source",
    ]);
    expect(sdkCall.mock.calls[0][1]).toEqual({
      view: "/tmp/lore-desktop-view-files/y.view",
    });
  });

  it("cleans up the written view file once the command ends", async () => {
    writeViewFileMock.mockResolvedValue("/tmp/lore-desktop-view-files/z.view");

    await handler(makeIpcEvent(), makeArgs({ viewRules: ["/Engine"] }));

    expect(cleanupViewFileMock).toHaveBeenCalledWith(
      "/tmp/lore-desktop-view-files/z.view"
    );
  });

  it("cleans up nothing when no view file was written", async () => {
    await handler(makeIpcEvent(), makeArgs());
    expect(cleanupViewFileMock).toHaveBeenCalledWith(undefined);
  });

  // A hard failure in writeViewFile (e.g. a cap rejection) must still fail the
  // command cleanly through the existing abnormal-termination path, not throw
  // out of the IPC handler.
  it("fails the command, not the IPC handler, when writeViewFile rejects", async () => {
    writeViewFileMock.mockRejectedValue(new Error("View has too many rules"));
    const sdkCall = vi.mocked(lore).branchInfo as ReturnType<typeof vi.fn>;

    const result = await handler(
      makeIpcEvent(),
      makeArgs({ viewRules: ["/Engine"] })
    );

    expect(result.status).toBe(1);
    expect(sdkCall).not.toHaveBeenCalled();
    // Nothing was written, so there is nothing to clean up.
    expect(cleanupViewFileMock).toHaveBeenCalledWith(undefined);
  });
});

describe("shutdownLoreIPC", () => {
  beforeEach(() => {
    vi.mocked(lore).shutdown = vi.fn();
  });

  it("shuts Lore down when no in-process call is running", () => {
    shutdownLoreIPC();
    expect(lore.shutdown).toHaveBeenCalledTimes(1);
  });

  it("skips the blocking Lore shutdown while a call is still running", () => {
    shutdownLoreIPC({ callsStillRunning: true });
    expect(lore.shutdown).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining("Skipping Lore shutdown")
    );
  });
});
