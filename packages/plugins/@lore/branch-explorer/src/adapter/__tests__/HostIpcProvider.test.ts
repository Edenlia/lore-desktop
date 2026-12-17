// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MAX_ATTEMPTS, TIP_CONFIRM_INTERVAL_MS } from "../branchSetSync";
import { HostIpcProvider } from "../HostIpcProvider";

import type { HostIpcProviderDeps } from "../HostIpcProvider";
import type {
  IpcCallbackPayload,
  LoreCallbackPayload,
  LoreEvent,
  PlatformCallbackPayload,
} from "@lore-vcs/branch-visualizer";
import type {
  Branch,
  Disposable,
  Revision,
} from "@lore-vcs/desktop-plugins-sdk";

// The emit chokepoints and the handler-registration surface are internal;
// the acceptance criteria drive them directly, so reach past the public
// seam in the test only.
type Internal = {
  emitLore(payload: LoreCallbackPayload): void;
  emitPlatform(payload: PlatformCallbackPayload): void;
  reservePlatformSlot(): (params: PlatformCallbackPayload) => void;
  registerHandler(
    commandName: string,
    handler: (commandId: string, payload: unknown) => void
  ): void;
};

const internal = (p: HostIpcProvider): Internal => p as unknown as Internal;

// Build a mock HostIpcProviderDeps with the Option D surface.
const mockDeps = (): HostIpcProviderDeps =>
  ({
    data: {
      get: vi.fn(async () => []),
      on: vi.fn(() => ({ dispose: vi.fn() })),
    },
    commands: {
      call: vi.fn(async () => undefined),
      stream: vi.fn(() => ({ cancel: vi.fn(), then: vi.fn() })),
    },
    log: vi.fn(),
  }) as unknown as HostIpcProviderDeps;

const mockDepsWithLog = (): {
  deps: HostIpcProviderDeps;
  log: ReturnType<typeof vi.fn>;
} => {
  const log = vi.fn();
  return {
    deps: {
      data: {
        get: vi.fn(async () => []),
        on: vi.fn(() => ({ dispose: vi.fn() })),
      },
      commands: {
        call: vi.fn(async () => undefined),
        stream: vi.fn(() => ({ cancel: vi.fn(), then: vi.fn() })),
      },
      log,
    } as unknown as HostIpcProviderDeps,
    log,
  };
};

// Equals LoreCommands.BRANCH_LIST from branch-visualizer (not exported from
// the package barrel; the viz sends this literal via provider.send).
const BRANCH_LIST = "lore_branch_list";

const lorePayload = (commandId: string): LoreCallbackPayload => ({
  event: { tagName: "branchList" } as unknown as LoreEvent,
  commandId,
  commandName: "lore:event",
});

const platformPayload = (commandId: string): PlatformCallbackPayload => ({
  event: JSON.stringify({ tagName: "filter", data: {} }),
  commandId,
  commandName: "platform:event",
});

describe("HostIpcProvider", () => {
  it("constructs with mock deps and satisfies the IIpcProvider seam", () => {
    const provider = new HostIpcProvider(mockDeps());
    expect(typeof provider.send).toBe("function");
    expect(typeof provider.on).toBe("function");
    expect(typeof provider.init).toBe("function");
    expect(typeof provider.dispose).toBe("function");
    expect(typeof provider.setVisible).toBe("function");
  });

  it("registers a single on callback", () => {
    const provider = new HostIpcProvider(mockDeps());
    const cb = vi.fn();
    provider.on(cb);
    internal(provider).emitLore(lorePayload("cmd-1"));
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it("routes emitLore through the callback with a LoreCallbackPayload", () => {
    const provider = new HostIpcProvider(mockDeps());
    const received: IpcCallbackPayload[] = [];
    provider.on((payload) => received.push(payload));

    internal(provider).emitLore(lorePayload("cmd-1"));

    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      commandId: "cmd-1",
      commandName: "lore:event",
    });
    expect(received[0].event).toEqual({ tagName: "branchList" });
  });

  it("routes emitPlatform through the callback with a PlatformCallbackPayload", () => {
    const provider = new HostIpcProvider(mockDeps());
    const received: IpcCallbackPayload[] = [];
    provider.on((payload) => received.push(payload));

    internal(provider).emitPlatform(platformPayload("cmd-2"));

    expect(received).toHaveLength(1);
    expect(received[0]).toEqual({
      event: JSON.stringify({ tagName: "filter", data: {} }),
      commandId: "cmd-2",
      commandName: "platform:event",
    });
  });

  it("does not emit before a callback is registered", () => {
    const provider = new HostIpcProvider(mockDeps());
    expect(() =>
      internal(provider).emitPlatform(platformPayload("cmd-2"))
    ).not.toThrow();
  });

  it("emits a reserved-then-filled slot in reservation order", () => {
    const provider = new HostIpcProvider(mockDeps());
    const received: IpcCallbackPayload[] = [];
    provider.on((payload) => received.push(payload));

    // Hide so both the reserved slot and the later event buffer.
    provider.setVisible(false);

    // Reserve A first, then emit B behind it, then fill A last.
    const fillA = internal(provider).reservePlatformSlot();
    internal(provider).emitPlatform(platformPayload("B"));
    fillA(platformPayload("A"));

    // Nothing delivered while hidden.
    expect(received).toHaveLength(0);

    provider.setVisible(true);

    // A was reserved before B, so it drains first despite being filled last.
    expect(received.map((r) => r.commandId)).toEqual(["A", "B"]);
  });

  describe("hidden-view defer/replay", () => {
    it("does not deliver platform events emitted while hidden", () => {
      const provider = new HostIpcProvider(mockDeps());
      const received: IpcCallbackPayload[] = [];
      provider.on((payload) => received.push(payload));

      provider.setVisible(false);
      internal(provider).emitPlatform(platformPayload("A"));
      internal(provider).emitPlatform(platformPayload("B"));

      expect(received).toHaveLength(0);
    });

    it("replays hidden platform events in FIFO order on setVisible(true)", () => {
      const provider = new HostIpcProvider(mockDeps());
      const received: IpcCallbackPayload[] = [];
      provider.on((payload) => received.push(payload));

      provider.setVisible(false);
      internal(provider).emitPlatform(platformPayload("A"));
      internal(provider).emitPlatform(platformPayload("B"));
      internal(provider).emitPlatform(platformPayload("C"));

      provider.setVisible(true);

      expect(received.map((r) => r.commandId)).toEqual(["A", "B", "C"]);
    });

    it("keeps only the latest buffered branchPushed per branch while hidden", () => {
      const provider = new HostIpcProvider(mockDeps());
      const received: IpcCallbackPayload[] = [];
      provider.on((payload) => received.push(payload));
      const pushed = (branchId: string, revisionId: string) => ({
        event: JSON.stringify({
          tagName: "branchPushed",
          data: { branchId, revisionId },
        }),
        commandId: `sync-branch-pushed-${branchId}`,
        commandName: "platform:event" as const,
      });

      provider.setVisible(false);
      internal(provider).emitPlatform(pushed("b1", "r1"));
      internal(provider).emitPlatform(platformPayload("A"));
      internal(provider).emitPlatform(pushed("b2", "s1"));
      internal(provider).emitPlatform(pushed("b1", "r2"));
      provider.setVisible(true);

      expect(
        received.map((r) => [r.commandId, (r as PlatformCallbackPayload).event])
      ).toEqual([
        ["A", platformPayload("A").event],
        ["sync-branch-pushed-b2", pushed("b2", "s1").event],
        ["sync-branch-pushed-b1", pushed("b1", "r2").event],
      ]);
    });

    it("delivers platform events immediately while visible", () => {
      const provider = new HostIpcProvider(mockDeps());
      const received: IpcCallbackPayload[] = [];
      provider.on((payload) => received.push(payload));

      internal(provider).emitPlatform(platformPayload("A"));
      expect(received.map((r) => r.commandId)).toEqual(["A"]);

      internal(provider).emitPlatform(platformPayload("B"));
      expect(received.map((r) => r.commandId)).toEqual(["A", "B"]);
    });

    it("resumes immediate delivery for events emitted after becoming visible", () => {
      const provider = new HostIpcProvider(mockDeps());
      const received: IpcCallbackPayload[] = [];
      provider.on((payload) => received.push(payload));

      provider.setVisible(false);
      internal(provider).emitPlatform(platformPayload("A"));
      provider.setVisible(true);
      internal(provider).emitPlatform(platformPayload("B"));

      expect(received.map((r) => r.commandId)).toEqual(["A", "B"]);
    });
  });

  describe("focus", () => {
    const parseFocus = (
      p: IpcCallbackPayload
    ): {
      tagName: string;
      data: { branchId: string; revisionId: string };
    } =>
      JSON.parse((p as PlatformCallbackPayload).event) as {
        tagName: string;
        data: { branchId: string; revisionId: string };
      };

    it("emits a focusRevision platform event carrying the branch and revision ids", () => {
      const provider = new HostIpcProvider(mockDeps());
      const received: IpcCallbackPayload[] = [];
      provider.on((p) => received.push(p));

      provider.focusRevision("b1", "rev-1");

      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({
        commandId: "focus-revision",
        commandName: "platform:event",
      });
      expect(parseFocus(received[0])).toEqual({
        tagName: "focusRevision",
        data: { branchId: "b1", revisionId: "rev-1" },
      });
    });

    it("routes through the platform FIFO: defers while hidden, replays on setVisible(true)", () => {
      const provider = new HostIpcProvider(mockDeps());
      const received: IpcCallbackPayload[] = [];
      provider.on((p) => received.push(p));

      provider.setVisible(false);
      provider.focusRevision("b1", "rev-1");
      expect(received).toHaveLength(0);

      provider.setVisible(true);
      expect(received).toHaveLength(1);
      expect(parseFocus(received[0]).data).toEqual({
        branchId: "b1",
        revisionId: "rev-1",
      });
    });
  });

  describe("branchUnarchived", () => {
    it("emits a branchUnarchived platform event so a restored personal lane leaves the archived state", () => {
      const provider = new HostIpcProvider(mockDeps());
      const received: IpcCallbackPayload[] = [];
      provider.on((p) => received.push(p));

      provider.branchUnarchived("personal-1");

      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({ commandName: "platform:event" });
      expect(
        JSON.parse((received[0] as { event: string }).event) as unknown
      ).toEqual({
        tagName: "branchUnarchived",
        data: { branchId: "personal-1" },
      });
    });
  });

  describe("platform-event synthesis", () => {
    const B = (over: Partial<Branch>): Branch =>
      ({
        id: "b1",
        name: "b1",
        location: "local",
        latest: "rev-1",
        isCurrent: false,
        ...over,
      }) as unknown as Branch;

    const parsePlatform = (
      p: IpcCallbackPayload
    ): { tagName: string; data: Record<string, string> } =>
      JSON.parse((p as PlatformCallbackPayload).event) as {
        tagName: string;
        data: Record<string, string>;
      };

    // Build deps where data.on("repository.branches") captures the handler
    // so tests can fire branch changes manually.
    const makeSyncDeps = (): {
      deps: HostIpcProviderDeps;
      fire: (branches: readonly Branch[]) => void;
      streamNext: ReturnType<typeof vi.fn>;
      branchesDispose: ReturnType<typeof vi.fn>;
    } => {
      let branchHandler: ((branches: Branch[]) => void) | null = null;
      const branchesDispose = vi.fn();
      // commands.stream mock that captures the callbacks so tests can
      // control what the tip-confirm poll receives.
      const streamNext = vi.fn();
      const deps = {
        log: vi.fn(),
        data: {
          get: vi.fn(async () => []),
          on: vi.fn(
            (key: string, cbOrArgs: unknown, _cb?: unknown): Disposable => {
              if (key === "repository.branches") {
                branchHandler = cbOrArgs as (branches: Branch[]) => void;
                return { dispose: branchesDispose };
              }
              // For currentRevision, just capture but don't auto-fire
              return { dispose: vi.fn() };
            }
          ),
        },
        commands: {
          call: vi.fn(async () => undefined),
          stream: vi.fn(
            (
              _key: string,
              _args: unknown,
              cbs?: {
                next?: (v: unknown) => void;
                error?: (e: Error) => void;
                complete?: () => void;
              }
            ) => {
              // Simulate a stream that resolves with empty revisions by default
              if (cbs?.next) streamNext.mockImplementation(cbs.next);
              if (cbs?.complete) {
                // Auto-complete after next tick
                Promise.resolve().then(() => cbs.complete?.());
              }
              return { cancel: vi.fn(), then: vi.fn() };
            }
          ),
        },
      } as unknown as HostIpcProviderDeps;
      return {
        deps,
        fire: (branches) => branchHandler?.(branches as Branch[]),
        streamNext,
        branchesDispose,
      };
    };

    // init() seeds the initial filter platform event; the diff-event
    // assertions below ignore it and look only at branch-set synthesis.
    const diffEvents = (
      received: readonly IpcCallbackPayload[]
    ): IpcCallbackPayload[] =>
      received.filter((p) => parsePlatform(p).tagName !== "filter");

    beforeEach(() => {
      vi.stubGlobal("queueMicrotask", (cb: () => void) => cb());
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });

    it("establishes a baseline on the first branch change with no emit", () => {
      const { deps, fire } = makeSyncDeps();
      const provider = new HostIpcProvider(deps);
      const received: IpcCallbackPayload[] = [];
      provider.on((p) => received.push(p));
      provider.init();

      fire([B({ id: "a" }), B({ id: "b" })]);

      expect(diffEvents(received)).toHaveLength(0);
    });

    describe("Remote flag and branch list delivered in one host flush", () => {
      beforeEach(() => {
        vi.unstubAllGlobals();
      });

      const setup = () => {
        const handlers: Record<string, (value: never) => void> =
          Object.create(null);
        const deps = {
          log: vi.fn(),
          data: {
            get: vi.fn(async () => []),
            on: vi.fn((key: string, cb: unknown): Disposable => {
              handlers[key] = cb as (value: never) => void;
              return { dispose: vi.fn() };
            }),
          },
          commands: {
            call: vi.fn(async () => undefined),
            stream: vi.fn(() => ({ cancel: vi.fn(), then: vi.fn() })),
          },
          events: {
            on: vi.fn((key: string, cb: unknown): Disposable => {
              eventHandlers[key] = cb as (payloads: never[]) => void;
              return { dispose: vi.fn() };
            }),
          },
        } as unknown as HostIpcProviderDeps;
        const eventHandlers: Record<string, (payloads: never[]) => void> =
          Object.create(null);
        const provider = new HostIpcProvider(deps);
        const received: IpcCallbackPayload[] = [];
        provider.on((p) => received.push(p));
        provider.init();
        const synthesized = () =>
          received.filter((p) => parsePlatform(p).tagName !== "filter");
        const flush = async () => {
          await Promise.resolve();
          await Promise.resolve();
        };
        const remoteSettled = () =>
          eventHandlers["branches.updated"]([
            { location: "remote" },
          ] as never[]);
        return { handlers, provider, synthesized, flush, remoteSettled };
      };
      const local = [B({ id: "a", latest: "0000000" })];
      const both = [
        ...local,
        B({ id: "r", latest: "0000000", location: "remote" }),
      ];

      it("emits no branchArchived or branchCreated when the list is delivered before the flag", async () => {
        const { handlers, synthesized, flush } = setup();
        handlers["repository.remoteBranchesEnabled"](true as never);
        handlers["repository.branches"](both as never);
        await flush();

        handlers["repository.branches"](local as never);
        handlers["repository.remoteBranchesEnabled"](false as never);
        await flush();

        handlers["repository.branches"](both as never);
        handlers["repository.remoteBranchesEnabled"](true as never);
        await flush();

        expect(synthesized()).toHaveLength(0);
      });

      it("buffers nothing for a hidden page when the list is delivered before the flag", async () => {
        const { handlers, provider, synthesized, flush } = setup();
        handlers["repository.remoteBranchesEnabled"](true as never);
        handlers["repository.branches"](both as never);
        await flush();
        provider.setVisible(false);

        handlers["repository.branches"](local as never);
        handlers["repository.remoteBranchesEnabled"](false as never);
        await flush();
        provider.setVisible(true);

        expect(synthesized()).toHaveLength(0);
      });

      it("emits no branchArchived or branchCreated when the remote scope switches", async () => {
        const { handlers, synthesized, flush } = setup();
        handlers["repository.remoteBranchesEnabled"](true as never);
        handlers["repository.remoteBranchScope"]("all" as never);
        handlers["repository.branches"](both as never);
        await flush();

        handlers["repository.branches"](local as never);
        handlers["repository.remoteBranchScope"]("mine" as never);
        await flush();

        handlers["repository.branches"](both as never);
        handlers["repository.remoteBranchScope"]("all" as never);
        await flush();

        expect(synthesized()).toHaveLength(0);
      });

      it("emits no branchArchived or branchCreated when the scope is delivered before the list", async () => {
        const { handlers, synthesized, flush } = setup();
        handlers["repository.remoteBranchesEnabled"](true as never);
        handlers["repository.remoteBranchScope"]("all" as never);
        handlers["repository.branches"](both as never);
        await flush();

        handlers["repository.remoteBranchScope"]("mine" as never);
        handlers["repository.branches"](local as never);
        await flush();

        handlers["repository.remoteBranchScope"]("all" as never);
        handlers["repository.branches"](both as never);
        await flush();

        expect(synthesized()).toHaveLength(0);
      });

      describe("Mine to All with the full list streaming in batches", () => {
        const mine = [
          ...local,
          B({ id: "m", latest: "0000000", location: "remote" }),
        ];
        const batch1 = [
          ...mine,
          B({ id: "r1", latest: "0000000", location: "remote" }),
        ];
        const batch2 = [
          ...batch1,
          B({ id: "r2", latest: "0000000", location: "remote" }),
        ];
        const switchToAllInBatches = async (
          s: ReturnType<typeof setup>
        ): Promise<void> => {
          s.handlers["repository.remoteBranchesEnabled"](true as never);
          s.handlers["repository.remoteBranchScope"]("mine" as never);
          s.handlers["repository.branches"](mine as never);
          await s.flush();

          s.handlers["repository.remoteBranchScope"]("all" as never);
          s.handlers["repository.branches"](batch1 as never);
          await s.flush();
          s.handlers["repository.branches"](batch2 as never);
          await s.flush();
          s.remoteSettled();
          await s.flush();
        };

        it("emits no branchCreated or branchArchived for the later batches", async () => {
          const s = setup();
          await switchToAllInBatches(s);

          expect(s.synthesized()).toHaveLength(0);
        });

        it("emits branchCreated for a local branch created after Remote is turned off", async () => {
          const s = setup();
          await switchToAllInBatches(s);

          s.handlers["repository.remoteBranchScope"](null as never);
          s.handlers["repository.remoteBranchesEnabled"](false as never);
          s.handlers["repository.branches"](local as never);
          await s.flush();
          s.handlers["repository.branches"]([
            ...local,
            B({ id: "l2", latest: "0000000" }),
          ] as never);
          await s.flush();

          expect(s.synthesized()).toHaveLength(1);
          expect(parsePlatform(s.synthesized()[0]).tagName).toBe(
            "branchCreated"
          );
          expect(parsePlatform(s.synthesized()[0]).data.branchId).toBe("l2");
        });

        it("still emits branchCreated for a branch that appears after the All listing settles", async () => {
          const s = setup();
          await switchToAllInBatches(s);

          s.handlers["repository.branches"]([
            ...batch2,
            B({ id: "r3", latest: "0000000", location: "remote" }),
          ] as never);
          await s.flush();

          expect(s.synthesized()).toHaveLength(1);
          expect(parsePlatform(s.synthesized()[0]).tagName).toBe(
            "branchCreated"
          );
          expect(parsePlatform(s.synthesized()[0]).data.branchId).toBe("r3");
        });
      });

      it("emits branchArchived when the list changes without a scope change", async () => {
        const { handlers, synthesized, flush } = setup();
        handlers["repository.remoteBranchesEnabled"](true as never);
        handlers["repository.remoteBranchScope"]("all" as never);
        handlers["repository.branches"](both as never);
        await flush();

        handlers["repository.branches"](local as never);
        await flush();

        expect(synthesized()).toHaveLength(1);
        expect(parsePlatform(synthesized()[0]).tagName).toBe("branchArchived");
        expect(parsePlatform(synthesized()[0]).data.branchId).toBe("r");
      });
    });

    it("emits branchCreated for an added branch after the baseline", () => {
      const { deps, fire } = makeSyncDeps();
      const provider = new HostIpcProvider(deps);
      const received: IpcCallbackPayload[] = [];
      provider.on((p) => received.push(p));
      provider.init();

      fire([B({ id: "a", latest: "0000000" })]);
      fire([
        B({ id: "a", latest: "0000000" }),
        B({ id: "b", latest: "0000000" }),
      ]);

      expect(diffEvents(received).map((p) => parsePlatform(p).tagName)).toEqual(
        ["branchCreated"]
      );
      expect(parsePlatform(diffEvents(received)[0]).data.branchId).toBe("b");
    });

    it("confirms a local tip advance then emits branchCommitted once", async () => {
      vi.useFakeTimers();
      let streamCallCount = 0;
      const deps = {
        log: vi.fn(),
        data: {
          get: vi.fn(async () => []),
          on: vi.fn(() => ({ dispose: vi.fn() })),
        },
        commands: {
          call: vi.fn(async () => undefined),
          stream: vi.fn(
            (
              _key: string,
              _args: unknown,
              cbs?: { next?: (v: unknown) => void; complete?: () => void }
            ) => {
              streamCallCount += 1;
              const revisions =
                streamCallCount >= 2
                  ? [{ revision: "rev-2" } as unknown as Revision]
                  : [];
              // Deliver result asynchronously like a real stream
              Promise.resolve().then(() => {
                cbs?.next?.({ branchId: "a", revisions });
                cbs?.complete?.();
              });
              return { cancel: vi.fn(), then: vi.fn() };
            }
          ),
        },
      } as unknown as HostIpcProviderDeps;

      // Wire up the branch handler manually
      let branchHandler: ((branches: Branch[]) => void) | null = null;
      (deps.data.on as ReturnType<typeof vi.fn>).mockImplementation(
        (key: string, cb: unknown) => {
          if (key === "repository.branches") {
            branchHandler = cb as (branches: Branch[]) => void;
          }
          return { dispose: vi.fn() };
        }
      );

      const provider = new HostIpcProvider(deps);
      const received: IpcCallbackPayload[] = [];
      provider.on((p) => received.push(p));
      provider.init();

      branchHandler?.([
        B({ id: "a", location: "local", latest: "rev-1" }),
      ] as Branch[]);
      branchHandler?.([
        B({ id: "a", location: "local", latest: "rev-2" }),
      ] as Branch[]);

      await vi.advanceTimersByTimeAsync(TIP_CONFIRM_INTERVAL_MS * 3);

      const committed = received.filter(
        (p) => parsePlatform(p).tagName === "branchCommitted"
      );
      expect(committed).toHaveLength(1);
      expect(parsePlatform(committed[0]).data).toMatchObject({
        branchId: "a",
        revisionId: "rev-2",
      });
    });

    it("does not emit branchCommitted when the tip never resolves", async () => {
      vi.useFakeTimers();
      const deps = {
        log: vi.fn(),
        data: {
          get: vi.fn(async () => []),
          on: vi.fn(() => ({ dispose: vi.fn() })),
        },
        commands: {
          call: vi.fn(async () => undefined),
          stream: vi.fn(
            (
              _key: string,
              _args: unknown,
              cbs?: { next?: (v: unknown) => void; complete?: () => void }
            ) => {
              Promise.resolve().then(() => {
                cbs?.next?.({ branchId: "a", revisions: [] });
                cbs?.complete?.();
              });
              return { cancel: vi.fn(), then: vi.fn() };
            }
          ),
        },
      } as unknown as HostIpcProviderDeps;

      let branchHandler: ((branches: Branch[]) => void) | null = null;
      (deps.data.on as ReturnType<typeof vi.fn>).mockImplementation(
        (key: string, cb: unknown) => {
          if (key === "repository.branches") {
            branchHandler = cb as (branches: Branch[]) => void;
          }
          return { dispose: vi.fn() };
        }
      );

      const provider = new HostIpcProvider(deps);
      const received: IpcCallbackPayload[] = [];
      provider.on((p) => received.push(p));
      provider.init();

      branchHandler?.([
        B({ id: "a", location: "local", latest: "rev-1" }),
      ] as Branch[]);
      branchHandler?.([
        B({ id: "a", location: "local", latest: "rev-2" }),
      ] as Branch[]);

      await vi.advanceTimersByTimeAsync(
        TIP_CONFIRM_INTERVAL_MS * (MAX_ATTEMPTS + 2)
      );

      expect(
        received.filter((p) => parsePlatform(p).tagName === "branchCommitted")
      ).toHaveLength(0);
    });

    it("tip-confirm poll passes {length: 1, onlyBranch: true} to commands.stream", async () => {
      vi.useFakeTimers();
      const stream = vi.fn(
        (
          _key: string,
          _args: unknown,
          cbs?: { next?: (v: unknown) => void; complete?: () => void }
        ) => {
          Promise.resolve().then(() => {
            cbs?.next?.({ branchId: "a", revisions: [] });
            cbs?.complete?.();
          });
          return { cancel: vi.fn(), then: vi.fn() };
        }
      );
      const deps = {
        log: vi.fn(),
        data: {
          get: vi.fn(async () => []),
          on: vi.fn(() => ({ dispose: vi.fn() })),
        },
        commands: {
          call: vi.fn(async () => undefined),
          stream,
        },
      } as unknown as HostIpcProviderDeps;

      let branchHandler: ((branches: Branch[]) => void) | null = null;
      (deps.data.on as ReturnType<typeof vi.fn>).mockImplementation(
        (key: string, cb: unknown) => {
          if (key === "repository.branches") {
            branchHandler = cb as (branches: Branch[]) => void;
          }
          return { dispose: vi.fn() };
        }
      );

      const provider = new HostIpcProvider(deps);
      provider.on(vi.fn());
      provider.init();

      branchHandler?.([
        B({ id: "a", location: "local", latest: "rev-1" }),
      ] as Branch[]);
      branchHandler?.([
        B({ id: "a", location: "local", latest: "rev-2" }),
      ] as Branch[]);

      await vi.advanceTimersByTimeAsync(TIP_CONFIRM_INTERVAL_MS);

      expect(stream).toHaveBeenCalled();
      const revisionsCalls = stream.mock.calls.filter(
        (c: unknown[]) => c[0] === "repository.fetchRevisions"
      );
      expect(revisionsCalls.length).toBeGreaterThan(0);
      expect(revisionsCalls[0][1]).toMatchObject({
        branchIds: ["a"],
        length: 1,
        onlyBranch: true,
      });
    });

    it("dispose tears down the branch subscription and stops future emits", () => {
      const { deps, fire, branchesDispose } = makeSyncDeps();
      const provider = new HostIpcProvider(deps);
      const received: IpcCallbackPayload[] = [];
      provider.on((p) => received.push(p));
      provider.init();
      fire([B({ id: "a", latest: "0000000" })]);

      provider.dispose();

      expect(branchesDispose).toHaveBeenCalledTimes(1);
      // The handler reference is dropped; a stray late fire is a no-op.
      fire([
        B({ id: "a", latest: "0000000" }),
        B({ id: "b", latest: "0000000" }),
      ]);
      expect(diffEvents(received)).toHaveLength(0);
    });

    it("contains a throw from the data.on(repository.branches) callback and keeps processing later events", () => {
      const { deps, fire } = makeSyncDeps();
      const provider = new HostIpcProvider(deps);
      const created: string[] = [];
      provider.on((p) => {
        const parsed = parsePlatform(p);
        if (parsed.tagName === "branchCreated") {
          created.push(parsed.data.branchId);
          // Throw on the first synthesized branchCreated only.
          if (parsed.data.branchId === "b") throw new Error("boom");
        }
      });
      provider.init();
      fire([B({ id: "a", latest: "0000000" })]);

      expect(() =>
        fire([
          B({ id: "a", latest: "0000000" }),
          B({ id: "b", latest: "0000000" }),
        ])
      ).not.toThrow();

      // A subsequent branch change is still synthesized after the contained throw.
      fire([
        B({ id: "a", latest: "0000000" }),
        B({ id: "c", latest: "0000000" }),
      ]);
      expect(created).toContain("c");
    });
  });

  describe("init seeds", () => {
    const tick = (): Promise<void> =>
      new Promise((resolve) => setTimeout(resolve, 0));

    const parseSeed = (
      p: IpcCallbackPayload
    ): { tagName: string; data: Record<string, unknown> } =>
      JSON.parse((p as PlatformCallbackPayload).event) as {
        tagName: string;
        data: Record<string, unknown>;
      };

    const seedsWithTag = (
      received: readonly IpcCallbackPayload[],
      tagName: string
    ): IpcCallbackPayload[] =>
      received.filter((p) => parseSeed(p).tagName === tagName);

    // Build deps where data.on("repository.currentRevision") captures the
    // handler and optionally fires the replay-1 value immediately.
    const makeSeedDeps = (
      currentRevision: string | null
    ): {
      deps: HostIpcProviderDeps;
      fireCurrentRevision: (revision: string | null) => void;
      currentRevisionDispose: ReturnType<typeof vi.fn>;
    } => {
      let currentRevisionHandler: ((revision: string | null) => void) | null =
        null;
      const currentRevisionDispose = vi.fn();
      const deps = {
        log: vi.fn(),
        data: {
          get: vi.fn(async () => []),
          on: vi.fn((key: string, cbOrArgs: unknown): Disposable => {
            if (key === "repository.branches") {
              // No-op for branches in seed tests
              return { dispose: vi.fn() };
            }
            if (key === "repository.currentRevision") {
              currentRevisionHandler = cbOrArgs as (
                revision: string | null
              ) => void;
              // Replay-1: fire immediately with the current value
              if (currentRevision !== undefined) {
                currentRevisionHandler(currentRevision);
              }
              return { dispose: currentRevisionDispose };
            }
            return { dispose: vi.fn() };
          }),
        },
        commands: {
          call: vi.fn(async () => undefined),
          stream: vi.fn(() => ({ cancel: vi.fn(), then: vi.fn() })),
        },
      } as unknown as HostIpcProviderDeps;
      return {
        deps,
        fireCurrentRevision: (revision) => currentRevisionHandler?.(revision),
        currentRevisionDispose,
      };
    };

    it("emits exactly one filter event with showAllPersonalBranches true", () => {
      const { deps } = makeSeedDeps(null);
      const provider = new HostIpcProvider(deps);
      const received: IpcCallbackPayload[] = [];
      provider.on((p) => received.push(p));

      provider.init();

      const filters = seedsWithTag(received, "filter");
      expect(filters).toHaveLength(1);
      expect(parseSeed(filters[0]).data).toEqual({
        showAllPersonalBranches: true,
        shownPersonalBranchOwners: [],
      });
    });

    it("emits exactly one branchSynced seeded from a current non-zero revision (replay-1)", () => {
      const { deps } = makeSeedDeps("rev-abc");
      const provider = new HostIpcProvider(deps);
      const received: IpcCallbackPayload[] = [];
      provider.on((p) => received.push(p));

      provider.init();

      // Replay-1 fires synchronously, so no tick needed
      const synced = seedsWithTag(received, "branchSynced");
      expect(synced).toHaveLength(1);
      expect(parseSeed(synced[0]).data).toEqual({ revisionId: "rev-abc" });
    });

    it("emits no branchSynced when there is no current revision", () => {
      const { deps } = makeSeedDeps(null);
      const provider = new HostIpcProvider(deps);
      const received: IpcCallbackPayload[] = [];
      provider.on((p) => received.push(p));

      provider.init();

      expect(seedsWithTag(received, "branchSynced")).toHaveLength(0);
    });

    it("emits no branchSynced when the current revision is the zero hash", () => {
      const { deps } = makeSeedDeps("0000000000000000000000000000000000000000");
      const provider = new HostIpcProvider(deps);
      const received: IpcCallbackPayload[] = [];
      provider.on((p) => received.push(p));

      provider.init();

      expect(seedsWithTag(received, "branchSynced")).toHaveLength(0);
    });

    it("emits branchSynced when data.on(repository.currentRevision) fires with a new non-zero revision", async () => {
      const { deps, fireCurrentRevision } = makeSeedDeps(null);
      const provider = new HostIpcProvider(deps);
      const received: IpcCallbackPayload[] = [];
      provider.on((p) => received.push(p));
      provider.init();
      await tick();
      received.length = 0;

      fireCurrentRevision("rev-9");

      const synced = seedsWithTag(received, "branchSynced");
      expect(synced).toHaveLength(1);
      expect(parseSeed(synced[0]).data).toEqual({ revisionId: "rev-9" });
    });

    it("dedups a repeated revision id on data.on(repository.currentRevision)", () => {
      const { deps, fireCurrentRevision } = makeSeedDeps("rev-1");
      const provider = new HostIpcProvider(deps);
      const received: IpcCallbackPayload[] = [];
      provider.on((p) => received.push(p));
      provider.init();
      received.length = 0;

      fireCurrentRevision("rev-1");

      expect(seedsWithTag(received, "branchSynced")).toHaveLength(0);
    });

    it("skips the zero hash on data.on(repository.currentRevision)", () => {
      const { deps, fireCurrentRevision } = makeSeedDeps("rev-1");
      const provider = new HostIpcProvider(deps);
      const received: IpcCallbackPayload[] = [];
      provider.on((p) => received.push(p));
      provider.init();
      received.length = 0;

      fireCurrentRevision("0000000000000000000000000000000000000000");

      expect(seedsWithTag(received, "branchSynced")).toHaveLength(0);
    });

    it("dispose tears down the current-revision subscription", () => {
      const { deps, currentRevisionDispose } = makeSeedDeps("rev-1");
      const provider = new HostIpcProvider(deps);
      provider.init();

      provider.dispose();

      expect(currentRevisionDispose).toHaveBeenCalledTimes(1);
    });

    it("delivers no branchSynced from data.on(repository.currentRevision) after dispose", async () => {
      const { deps, fireCurrentRevision } = makeSeedDeps(null);
      const provider = new HostIpcProvider(deps);
      const received: IpcCallbackPayload[] = [];
      provider.on((p) => received.push(p));
      provider.init();
      await tick();

      provider.dispose();
      received.length = 0;
      // The mock still holds the handler; the adapter's disposed guard must
      // keep this post-dispose fire from reaching the visualizer.
      fireCurrentRevision("rev-late");

      expect(received).toHaveLength(0);
    });

    it("contains a throw from the data.on(repository.currentRevision) callback and processes later events", async () => {
      const { deps, fireCurrentRevision } = makeSeedDeps(null);
      const provider = new HostIpcProvider(deps);
      const received: IpcCallbackPayload[] = [];
      provider.on((p) => {
        const parsed = parseSeed(p);
        if (
          parsed.tagName === "branchSynced" &&
          parsed.data.revisionId === "rev-1"
        )
          throw new Error("boom");
        received.push(p);
      });
      provider.init();
      await tick();

      expect(() => fireCurrentRevision("rev-1")).not.toThrow();

      fireCurrentRevision("rev-2");
      const synced = seedsWithTag(received, "branchSynced");
      expect(synced).toHaveLength(1);
      expect(parseSeed(synced[0]).data).toEqual({ revisionId: "rev-2" });
    });
  });

  describe("dispose stops in-flight work", () => {
    beforeEach(() => {
      vi.stubGlobal("queueMicrotask", (cb: () => void) => cb());
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    const B = (over: Partial<Branch>): Branch =>
      ({
        id: "b1",
        name: "b1",
        location: "local",
        latest: "rev-1",
        isCurrent: false,
        ...over,
      }) as unknown as Branch;

    const tick = (): Promise<void> =>
      new Promise((resolve) => setTimeout(resolve, 0));

    // Deps whose repository.fetchRevisions stream never settles on its own:
    // the test keeps the callbacks and the handle's cancel spy, so a tip
    // confirmation can be made to land after dispose().
    const makeHeldStreamDeps = (): {
      deps: HostIpcProviderDeps;
      fire: (branches: readonly Branch[]) => void;
      cancel: ReturnType<typeof vi.fn>;
      confirmTip: (revision: string) => void;
    } => {
      let branchHandler: ((branches: Branch[]) => void) | null = null;
      let held: {
        next?: (v: unknown) => void;
        complete?: () => void;
      } | null = null;
      const cancel = vi.fn();
      const deps = {
        log: vi.fn(),
        data: {
          get: vi.fn(async () => []),
          on: vi.fn((key: string, cb: unknown): Disposable => {
            if (key === "repository.branches") {
              branchHandler = cb as (branches: Branch[]) => void;
            }
            return { dispose: vi.fn() };
          }),
        },
        commands: {
          call: vi.fn(async () => undefined),
          stream: vi.fn(
            (
              key: string,
              _args: unknown,
              cbs?: { next?: (v: unknown) => void; complete?: () => void }
            ) => {
              if (key === "repository.fetchRevisions") held = cbs ?? null;
              return { cancel, then: vi.fn() };
            }
          ),
        },
      } as unknown as HostIpcProviderDeps;
      return {
        deps,
        fire: (branches) => branchHandler?.(branches as Branch[]),
        cancel,
        confirmTip: (revision) => {
          held?.next?.({
            branchId: "a",
            revisions: [{ revision } as unknown as Revision],
          });
          held?.complete?.();
        },
      };
    };

    // Baseline, then a local tip advance — which starts the tip-confirm
    // stream synchronously.
    const advanceLocalTip = (fire: (b: readonly Branch[]) => void): void => {
      fire([B({ id: "a", location: "local", latest: "rev-1" })]);
      fire([B({ id: "a", location: "local", latest: "rev-2" })]);
    };

    it("cancels the in-flight tip-confirm stream handle", () => {
      const { deps, fire, cancel } = makeHeldStreamDeps();
      const provider = new HostIpcProvider(deps);
      provider.on(vi.fn());
      provider.init();
      advanceLocalTip(fire);

      provider.dispose();

      expect(cancel).toHaveBeenCalledTimes(1);
    });

    it("does not cancel a tip-confirm stream that already completed", async () => {
      const { deps, fire, cancel, confirmTip } = makeHeldStreamDeps();
      const provider = new HostIpcProvider(deps);
      provider.on(vi.fn());
      provider.init();
      advanceLocalTip(fire);
      confirmTip("rev-2");
      await tick();

      provider.dispose();

      expect(cancel).not.toHaveBeenCalled();
    });

    it("does not call the callback when a tip confirmation lands after dispose", async () => {
      const { deps, fire, confirmTip } = makeHeldStreamDeps();
      const provider = new HostIpcProvider(deps);
      const received: IpcCallbackPayload[] = [];
      provider.on((p) => received.push(p));
      provider.init();
      advanceLocalTip(fire);

      provider.dispose();
      received.length = 0;
      // cancel() is best-effort across the bridge, so a completion already
      // in flight can still arrive after teardown.
      confirmTip("rev-2");
      await tick();

      expect(received).toHaveLength(0);
    });

    // A cold-cache branch-list request parks on a `repository.branches`
    // subscription owned by the short-circuit handler, not by init(); only
    // the provider's dispose can reach it. init() is deliberately not called
    // here so that wait is the sole subscription under test.
    it("removes the cold-cache branch-list subscription and emits nothing when the list arrives later", async () => {
      const subDispose = vi.fn();
      let deliver: ((branches: Branch[] | undefined) => void) | null = null;
      const dataOn = vi.fn((key: string, cb: unknown): Disposable => {
        if (key === "repository.branches") {
          deliver = cb as (branches: Branch[] | undefined) => void;
          return { dispose: subDispose };
        }
        return { dispose: vi.fn() };
      });
      const deps = {
        log: vi.fn(),
        data: {
          get: vi.fn(async () => undefined),
          on: dataOn,
        },
        commands: {
          call: vi.fn(async () => undefined),
          stream: vi.fn(() => ({ cancel: vi.fn(), then: vi.fn() })),
        },
      } as unknown as HostIpcProviderDeps;
      const provider = new HostIpcProvider(deps);
      const received: IpcCallbackPayload[] = [];
      provider.on((p) => received.push(p));

      provider.send("cmd-cold", BRANCH_LIST, {});
      await tick();
      expect(dataOn).toHaveBeenCalledWith(
        "repository.branches",
        expect.any(Function)
      );

      provider.dispose();

      expect(subDispose).toHaveBeenCalledTimes(1);
      deliver?.([B({ id: "a", location: "local" })]);
      await tick();

      expect(received).toHaveLength(0);
    });

    it("no-ops both emit chokepoints after dispose", () => {
      const { deps } = makeHeldStreamDeps();
      const provider = new HostIpcProvider(deps);
      const received: IpcCallbackPayload[] = [];
      provider.on((p) => received.push(p));
      provider.init();

      provider.dispose();
      received.length = 0;
      internal(provider).emitPlatform(platformPayload("late-platform"));
      internal(provider).emitLore(lorePayload("late-lore"));

      expect(received).toHaveLength(0);
    });
  });

  it("send routes a registered command to its handler via the router", () => {
    const provider = new HostIpcProvider(mockDeps());
    const branchListHandler = vi.fn();
    internal(provider).registerHandler(BRANCH_LIST, branchListHandler);

    provider.send("cmd-1", BRANCH_LIST, { length: 10 });

    expect(branchListHandler).toHaveBeenCalledTimes(1);
    expect(branchListHandler).toHaveBeenCalledWith("cmd-1", { length: 10 });
  });

  describe("command short-circuits", () => {
    const BRANCH_INFO = "lore_branch_info";
    const REVISION_HISTORY = "lore_revision_history";

    const RB = (over: Partial<Branch>): Branch =>
      ({
        id: "b1",
        name: "b1",
        location: "local",
        latest: "rev-1",
        isCurrent: false,
        stack: [],
        ...over,
      }) as unknown as Branch;

    const tick = (): Promise<void> =>
      new Promise((resolve) => setTimeout(resolve, 0));

    const loreTag = (p: IpcCallbackPayload): string =>
      ((p as LoreCallbackPayload).event as unknown as { tagName: string })
        .tagName;

    const makeRepoDeps = (
      branchList: readonly Branch[]
    ): {
      deps: HostIpcProviderDeps;
      dataGet: ReturnType<typeof vi.fn>;
      stream: ReturnType<typeof vi.fn>;
    } => {
      const dataGet = vi.fn(async (key: string) => {
        if (key === "repository.branches") return branchList;
        return [];
      });
      const stream = vi.fn(
        (
          _key: string,
          _args: unknown,
          cbs?: {
            next?: (v: unknown) => void;
            error?: (e: Error) => void;
            complete?: () => void;
          }
        ) => {
          // Default: empty stream
          Promise.resolve().then(() => cbs?.complete?.());
          return { cancel: vi.fn(), then: vi.fn() };
        }
      );
      const deps = {
        log: vi.fn(),
        data: {
          get: dataGet,
          on: vi.fn(() => ({ dispose: vi.fn() })),
        },
        commands: {
          call: vi.fn(async () => undefined),
          stream,
        },
      } as unknown as HostIpcProviderDeps;
      return { deps, dataGet, stream };
    };

    it("branchList emits begin/entry(×N)/end/complete (local then remote) from data.get", async () => {
      const { deps, stream } = makeRepoDeps([
        RB({ id: "a", location: "local" }),
        RB({ id: "b", location: "local" }),
        RB({ id: "c", location: "remote" }),
      ]);
      const provider = new HostIpcProvider(deps);
      const received: IpcCallbackPayload[] = [];
      provider.on((p) => received.push(p));

      provider.send("cmd-1", BRANCH_LIST, {});
      await tick();

      expect(received.map(loreTag)).toEqual([
        "branchListBegin",
        "branchListEntry",
        "branchListEntry",
        "branchListEnd",
        "branchListBegin",
        "branchListEntry",
        "branchListEnd",
        "complete",
      ]);
      // No redundant stream call for data the host already holds.
      expect(stream).not.toHaveBeenCalled();
    });

    it("branchInfo emits branchInfo + complete for the requested branch", async () => {
      const { deps, stream } = makeRepoDeps([
        RB({ id: "a", name: "alpha" }),
        RB({ id: "b", name: "beta" }),
      ]);
      const provider = new HostIpcProvider(deps);
      const received: IpcCallbackPayload[] = [];
      provider.on((p) => received.push(p));

      provider.send("cmd-2", BRANCH_INFO, { Branch: "b" });
      await tick();

      expect(received.map(loreTag)).toEqual(["branchInfo", "complete"]);
      expect(
        (
          (received[0] as LoreCallbackPayload).event as unknown as {
            data: { id: string };
          }
        ).data.id
      ).toBe("b");
      expect(stream).not.toHaveBeenCalled();
    });

    it("revisionHistory routes through commands.stream(repository.fetchRevisions)", async () => {
      const { deps, stream } = makeRepoDeps([
        RB({ id: "a", location: "local" }),
      ]);
      stream.mockImplementation(
        (
          key: string,
          _args: unknown,
          cbs?: { next?: (v: unknown) => void; complete?: () => void }
        ) => {
          if (key === "repository.fetchRevisions") {
            Promise.resolve().then(() => {
              cbs?.next?.({
                branchId: "a",
                revisions: [
                  {
                    revision: "r1",
                    revisionNumber: 1,
                    parent: ["p1", ""],
                    metadata: {},
                  } as unknown as Revision,
                ],
              });
              cbs?.complete?.();
            });
          } else {
            Promise.resolve().then(() => cbs?.complete?.());
          }
          return { cancel: vi.fn(), then: vi.fn() };
        }
      );
      const provider = new HostIpcProvider(deps);
      const received: IpcCallbackPayload[] = [];
      provider.on((p) => received.push(p));

      provider.send("cmd-3", REVISION_HISTORY, { Branch: "a" });
      await tick();

      expect(stream).toHaveBeenCalledTimes(1);
      expect(stream.mock.calls[0][0]).toBe("repository.fetchRevisions");
      expect(stream.mock.calls[0][1]).toMatchObject({ branchIds: ["a"] });
      const tags = received.map(loreTag);
      expect(tags).toContain("revisionHistoryEntry");
      expect(tags[tags.length - 1]).toBe("complete");
    });
  });

  describe("USER_INFO / REVISION_INFO", () => {
    const USER_INFO = "lore_auth_user_info";
    const REVISION_INFO = "lore_revision_info";
    const REVISION_HISTORY = "lore_revision_history";

    const tick = (): Promise<void> =>
      new Promise((resolve) => setTimeout(resolve, 0));

    const loreEvent = (
      p: IpcCallbackPayload
    ): { tag: number; tagName: string; data: Record<string, unknown> } =>
      (p as LoreCallbackPayload).event as unknown as {
        tag: number;
        tagName: string;
        data: Record<string, unknown>;
      };

    const makeDeps = (): {
      deps: HostIpcProviderDeps;
      call: ReturnType<typeof vi.fn>;
      dataGet: ReturnType<typeof vi.fn>;
      stream: ReturnType<typeof vi.fn>;
    } => {
      const call = vi.fn(async () => ({}));
      const dataGet = vi.fn(async () => []);
      const stream = vi.fn(
        (
          _key: string,
          _args: unknown,
          cbs?: { next?: (v: unknown) => void; complete?: () => void }
        ) => {
          Promise.resolve().then(() => cbs?.complete?.());
          return { cancel: vi.fn(), then: vi.fn() };
        }
      );
      const deps = {
        log: vi.fn(),
        data: {
          get: dataGet,
          on: vi.fn(() => ({ dispose: vi.fn() })),
        },
        commands: {
          call,
          stream,
        },
      } as unknown as HostIpcProviderDeps;
      return { deps, call, dataGet, stream };
    };

    it("USER_INFO emits an authUserInfo event built from commands.call(repository.users) + complete", async () => {
      const { deps, call } = makeDeps();
      call.mockImplementation(async (key: string) => {
        if (key === "repository.users") return { u1: { name: "Alice" } };
        return {};
      });
      const provider = new HostIpcProvider(deps);
      const received: IpcCallbackPayload[] = [];
      provider.on((p) => received.push(p));

      provider.send("cmd-u", USER_INFO, { Ids: ["u1"] });
      await tick();

      expect(call).toHaveBeenCalledWith("repository.users", {
        userIds: ["u1"],
      });
      expect(received.map((p) => loreEvent(p).tagName)).toEqual([
        "authUserInfo",
        "complete",
      ]);
      expect(loreEvent(received[0]).data).toEqual({ id: "u1", name: "Alice" });
    });

    // The current-user probe waits on repository.currentUser while the user
    // is unknown; the provider's teardown must end that wait silently.
    it("dispose() ends an open current-user probe without emitting", async () => {
      const { deps, call } = makeDeps();
      const subDispose = vi.fn();
      (deps.data.on as ReturnType<typeof vi.fn>).mockImplementation(() => ({
        dispose: subDispose,
      }));
      const provider = new HostIpcProvider(deps);
      const received: IpcCallbackPayload[] = [];
      provider.on((p) => received.push(p));

      provider.send("cmd-u2", USER_INFO);
      await tick();

      expect(call).not.toHaveBeenCalled();
      expect(deps.data.on).toHaveBeenCalledWith(
        "repository.currentUser",
        expect.any(Function)
      );
      expect(received).toEqual([]);

      provider.dispose();
      await tick();

      expect(subDispose).toHaveBeenCalledTimes(1);
      expect(received).toEqual([]);
    });

    it("REVISION_INFO for a cached revision emits its metadata + complete", async () => {
      const { deps, dataGet, stream } = makeDeps();
      const rev = {
        revision: "h1",
        revisionNumber: 7,
        parent: ["p1", "0"],
        metadata: {},
      } as unknown as Revision;
      // Populate the hash index by first draining revision history for b1.
      stream.mockImplementation(
        (
          key: string,
          _args: unknown,
          cbs?: { next?: (v: unknown) => void; complete?: () => void }
        ) => {
          if (key === "repository.fetchRevisions") {
            Promise.resolve().then(() => {
              cbs?.next?.({
                branchId: "b1",
                revisions: [rev],
              });
              cbs?.complete?.();
            });
          } else {
            Promise.resolve().then(() => cbs?.complete?.());
          }
          return { cancel: vi.fn(), then: vi.fn() };
        }
      );
      dataGet.mockImplementation(async (key: string, _args?: unknown) => {
        if (key === "repository.revisions") return [rev];
        return [];
      });
      const provider = new HostIpcProvider(deps);
      const received: IpcCallbackPayload[] = [];
      provider.on((p) => received.push(p));

      provider.send("cmd-h", REVISION_HISTORY, { Branch: "b1" });
      await tick();
      received.length = 0;

      provider.send("cmd-r", REVISION_INFO, { Revision: "h1" });
      await tick();

      expect(dataGet).toHaveBeenCalledWith("repository.revisions", {
        branchId: "b1",
      });
      expect(received.map((p) => loreEvent(p).tagName)).toEqual([
        "revisionInfo",
        "complete",
      ]);
      expect(loreEvent(received[0]).data).toEqual({
        revision: "h1",
        revisionNumber: 7,
        parent: ["p1", "0"],
      });
    });

    it("REVISION_INFO for an uncached revision emits complete without error", async () => {
      const { deps, dataGet } = makeDeps();
      const provider = new HostIpcProvider(deps);
      const received: IpcCallbackPayload[] = [];
      provider.on((p) => received.push(p));

      expect(() =>
        provider.send("cmd-r2", REVISION_INFO, { Revision: "unknown-hash" })
      ).not.toThrow();
      await tick();

      // data.get should not be called because the hash is not in the index
      expect(
        (dataGet as ReturnType<typeof vi.fn>).mock.calls.filter(
          (c: unknown[]) => c[0] === "repository.revisions"
        )
      ).toHaveLength(0);
      expect(received.map((p) => loreEvent(p).tagName)).toEqual(["complete"]);
    });
  });

  describe("mutation routing", () => {
    const ARCHIVE_BRANCH = "uefnArchiveBranch";
    const REVISION_SYNC = "uefnRevisionSync";

    const tick = (): Promise<void> =>
      new Promise((resolve) => setTimeout(resolve, 0));

    const RB = (over: Partial<Branch>): Branch =>
      ({
        id: "b1",
        name: "b1",
        location: "local",
        latest: "rev-1",
        isCurrent: false,
        ...over,
      }) as unknown as Branch;

    const makeMutationDeps = (
      branchList: readonly Branch[]
    ): {
      deps: HostIpcProviderDeps;
      dataGet: ReturnType<typeof vi.fn>;
      call: ReturnType<typeof vi.fn>;
    } => {
      const dataGet = vi.fn(async (key: string) => {
        if (key === "repository.branches") return branchList;
        return [];
      });
      const call = vi.fn(async () => undefined);
      const deps = {
        log: vi.fn(),
        data: {
          get: dataGet,
          on: vi.fn(() => ({ dispose: vi.fn() })),
        },
        commands: {
          call,
          stream: vi.fn(() => ({ cancel: vi.fn(), then: vi.fn() })),
        },
      } as unknown as HostIpcProviderDeps;
      return { deps, dataGet, call };
    };

    it("uefnArchiveBranch resolves id→name and calls commands.call(repository.archive) with the name", async () => {
      const { deps, call } = makeMutationDeps([
        RB({ id: "a", name: "alpha" }),
        RB({ id: "b", name: "beta" }),
      ]);
      const provider = new HostIpcProvider(deps);

      provider.send("cmd-1", ARCHIVE_BRANCH, { id: "b" });
      await tick();

      expect(call).toHaveBeenCalledTimes(1);
      expect(call).toHaveBeenCalledWith("repository.archive", {
        branchName: "beta",
      });
    });

    it("uefnArchiveBranch with a missing id does not mutate and does not throw", async () => {
      const { deps, dataGet, call } = makeMutationDeps([
        RB({ id: "a", name: "alpha" }),
      ]);
      const provider = new HostIpcProvider(deps);

      expect(() => provider.send("cmd-2", ARCHIVE_BRANCH, {})).not.toThrow();
      await tick();

      // data.get should not be called because the id guard fires first
      expect(
        (dataGet as ReturnType<typeof vi.fn>).mock.calls.filter(
          (c: unknown[]) => c[0] === "repository.branches"
        )
      ).toHaveLength(0);
      expect(call).not.toHaveBeenCalled();
    });

    it("uefnRevisionSync calls commands.call(repository.syncToRevision) with the revisionId", () => {
      const { deps, call } = makeMutationDeps([]);
      const provider = new HostIpcProvider(deps);

      provider.send("cmd-3", REVISION_SYNC, { revisionId: "hash-1" });

      expect(call).toHaveBeenCalledTimes(1);
      expect(call).toHaveBeenCalledWith("repository.syncToRevision", {
        revision: "hash-1",
      });
    });

    it("starts no command after dispose", async () => {
      const { deps, dataGet, call } = makeMutationDeps([
        RB({ id: "a", name: "alpha" }),
      ]);
      const provider = new HostIpcProvider(deps);
      provider.dispose();

      provider.send("cmd-5", REVISION_SYNC, { revisionId: "hash-1" });
      provider.send("cmd-6", ARCHIVE_BRANCH, { id: "a" });
      await tick();

      expect(call).not.toHaveBeenCalled();
      expect(dataGet).not.toHaveBeenCalled();
    });

    it("uefnRevisionSync with a missing revisionId does not mutate and does not throw", () => {
      const { deps, call } = makeMutationDeps([]);
      const provider = new HostIpcProvider(deps);

      expect(() => provider.send("cmd-4", REVISION_SYNC, {})).not.toThrow();

      expect(call).not.toHaveBeenCalled();
    });
  });

  describe("lifecycle + error isolation", () => {
    const makeRepoDeps = (): {
      deps: HostIpcProviderDeps;
      stream: ReturnType<typeof vi.fn>;
    } => {
      const stream = vi.fn(
        (
          key: string,
          _args: unknown,
          cbs?: { next?: (v: unknown) => void; complete?: () => void }
        ) => {
          if (key === "repository.fetchRevisions") {
            Promise.resolve().then(() => {
              cbs?.next?.({
                branchId: "a",
                revisions: [
                  {
                    revision: "r1",
                    revisionNumber: 1,
                    parent: ["p1", ""],
                    metadata: {},
                  } as unknown as Revision,
                ],
              });
              cbs?.complete?.();
            });
          } else {
            Promise.resolve().then(() => cbs?.complete?.());
          }
          return { cancel: vi.fn(), then: vi.fn() };
        }
      );
      const deps = {
        log: vi.fn(),
        data: {
          get: vi.fn(async () => []),
          on: vi.fn(() => ({ dispose: vi.fn() })),
        },
        commands: {
          call: vi.fn(async () => undefined),
          stream,
        },
      } as unknown as HostIpcProviderDeps;
      return { deps, stream };
    };

    it("dispose is idempotent (safe to call twice)", () => {
      const { deps } = makeRepoDeps();
      const provider = new HostIpcProvider(deps);
      provider.init();

      provider.dispose();
      expect(() => provider.dispose()).not.toThrow();
    });

    it("contains a throwing command handler and still processes a later good command", () => {
      const { deps } = makeRepoDeps();
      const provider = new HostIpcProvider(deps);
      const good = vi.fn();
      internal(provider).registerHandler("throws_cmd", () => {
        throw new Error("boom");
      });
      internal(provider).registerHandler("good_cmd", good);

      expect(() => provider.send("cmd-1", "throws_cmd", {})).not.toThrow();
      provider.send("cmd-2", "good_cmd", { ok: true });

      expect(good).toHaveBeenCalledTimes(1);
      expect(good).toHaveBeenCalledWith("cmd-2", { ok: true });
    });
  });

  describe("missing-parent fall-through via commands.stream(repository.revisionHistory)", () => {
    const REVISION_HISTORY = "lore_revision_history";

    const tick = (): Promise<void> =>
      new Promise((resolve) => setTimeout(resolve, 0));

    const loreTag = (p: IpcCallbackPayload): string =>
      ((p as LoreCallbackPayload).event as unknown as { tagName: string })
        .tagName;

    const makeFallthroughDeps = (): {
      deps: HostIpcProviderDeps;
      stream: ReturnType<typeof vi.fn>;
    } => {
      const stream = vi.fn(
        (
          key: string,
          _args: unknown,
          cbs?: {
            next?: (v: unknown) => void;
            error?: (e: Error) => void;
            complete?: () => void;
          }
        ) => {
          if (key === "repository.fetchRevisions") {
            // For the initial branch-known request to populate hash index
            Promise.resolve().then(() => {
              cbs?.next?.({
                branchId: "b1",
                revisions: [
                  {
                    revision: "r1",
                    revisionNumber: 1,
                    parent: ["p1", ""],
                    metadata: {},
                  } as unknown as Revision,
                ],
              });
              cbs?.complete?.();
            });
          } else if (key === "repository.revisionHistory") {
            // Fall-through path — don't auto-complete; let the test control it
          }
          return { cancel: vi.fn(), then: vi.fn() };
        }
      );
      const deps = {
        log: vi.fn(),
        data: {
          get: vi.fn(async () => []),
          on: vi.fn(() => ({ dispose: vi.fn() })),
        },
        commands: {
          call: vi.fn(async () => undefined),
          stream,
        },
      } as unknown as HostIpcProviderDeps;
      return { deps, stream };
    };

    it("falls through to commands.stream(repository.revisionHistory) for an unresolvable Revision-only request", async () => {
      const { deps, stream } = makeFallthroughDeps();
      const provider = new HostIpcProvider(deps);
      const received: IpcCallbackPayload[] = [];
      provider.on((p) => received.push(p));

      provider.send("cmd-mp", REVISION_HISTORY, { Revision: "deadbeef" });
      await tick();

      // Should have called stream with repository.revisionHistory
      const revHistoryCalls = stream.mock.calls.filter(
        (c: unknown[]) => c[0] === "repository.revisionHistory"
      );
      expect(revHistoryCalls).toHaveLength(1);
      expect(revHistoryCalls[0][1]).toEqual({
        revision: "deadbeef",
        length: 100,
        stopAtKnown: true,
      });
    });

    it("routes a resolvable Branch request through commands.stream(repository.fetchRevisions), not revisionHistory", async () => {
      const { deps, stream } = makeFallthroughDeps();
      const provider = new HostIpcProvider(deps);
      const received: IpcCallbackPayload[] = [];
      provider.on((p) => received.push(p));

      provider.send("cmd-b", REVISION_HISTORY, { Branch: "b1" });
      await tick();

      const revisionsCalls = stream.mock.calls.filter(
        (c: unknown[]) => c[0] === "repository.fetchRevisions"
      );
      const revHistoryCalls = stream.mock.calls.filter(
        (c: unknown[]) => c[0] === "repository.revisionHistory"
      );
      expect(revisionsCalls).toHaveLength(1);
      expect(revHistoryCalls).toHaveLength(0);
      expect(received.map(loreTag)).toContain("revisionHistoryEntry");
    });
  });

  describe("repository switch before tombstones finish loading", () => {
    it("clears categories, probes and the gate even though the gate never opened", () => {
      const handlers: Record<string, (v: unknown) => void> = {};
      const deps = mockDeps();
      (deps.data.on as unknown as ReturnType<typeof vi.fn>).mockImplementation(
        (key: string, cb: (v: unknown) => void) => {
          handlers[key] = cb;
          return { dispose: vi.fn() };
        }
      );
      const provider = new HostIpcProvider(deps);
      provider.init();
      const state = provider as unknown as {
        knownCategories: Record<string, string>;
        probedBranches: Record<string, true>;
        personalIds: { isOpen: boolean };
      };

      handlers["repository.branches"]([{ id: "old", category: "shared" }]);
      handlers["repository.personalBranchIds"](["old-personal"]);
      state.probedBranches["old"] = true;
      expect(state.personalIds.isOpen).toBe(false);

      handlers["repository.personalBranchIdsReady"](false);

      expect(Object.keys(state.knownCategories)).toEqual([]);
      expect(Object.keys(state.probedBranches)).toEqual([]);
      expect(state.personalIds.isOpen).toBe(false);
      expect(deps.commands.call).not.toHaveBeenCalledWith(
        "repository.refreshBranches",
        {}
      );
    });
  });

  it("send logs and does not throw for an unmapped command", () => {
    const { deps, log } = mockDepsWithLog();
    const provider = new HostIpcProvider(deps);

    expect(() => provider.send("cmd-x", "totally_unknown", {})).not.toThrow();

    expect(log).toHaveBeenCalledTimes(1);
    const warnCall = log.mock.calls.find((c: unknown[]) => c[0] === "warn") as [
      string,
      unknown[],
    ];
    expect(warnCall).toBeDefined();
    const message = String(warnCall[1][0]);
    expect(message).toContain("unmapped");
    expect(message).toContain("totally_unknown");
    expect(message).toContain("cmd-x");
  });
});
