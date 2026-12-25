// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import { join, sep } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { LORE_COMMAND_NAMES } from "../../lore-allowlist";
import {
  MAX_SIDECAR_BYTES,
  createInflightSidecar,
  recordAbandonedCommands,
  sidecarFileNameFor,
} from "../inflightSidecar";
import { createStuckCommands } from "../stuckCommands";

import type { SidecarCommand, SidecarFs } from "../inflightSidecar";
import type { AbandonedCommandRecord, WatchedCommand } from "../types";

const DIR = join("/logs", "secret-user");
const PID = 4242;
const OWN_FILE = join(DIR, sidecarFileNameFor(PID));
const ROOT = "/work/secret-repo";
const MTIME = Date.parse("2026-12-11T08:00:00.000Z");
const SUFFIX = "0123456789abcdef";
const TEMP = join(DIR, `inflight-${PID}.${SUFFIX}.tmp`);
const O_NOFOLLOW = 0x100;

type Entry = {
  content: string;
  mtimeMs: number;
  symlink?: boolean;
  fifo?: boolean;
  // A regular file at listing time, replaced by something else before open.
  fstatFifo?: boolean;
  // A regular file when listed, a link once claimed (as on Windows, where the
  // open would follow it).
  claimedSymlink?: boolean;
  // The opened descriptor is a different file from the one lstat saw.
  swappedBeforeOpen?: boolean;
  ino?: number;
};

const fsError = (code: string) => Object.assign(new Error(code), { code });

function memoryFs(initial: Record<string, Entry> = {}) {
  const files: Record<string, Entry> = Object.assign(
    Object.create(null),
    initial
  );
  const fds: Record<number, { path: string; position: number }> =
    Object.create(null);
  let nextFd = 3;
  let dirExists = true;
  const ops: string[] = [];
  const fs = {
    constants: { O_RDONLY: 0, O_NOFOLLOW, O_NONBLOCK: 0x800 },
    mkdirSync: vi.fn(() => {
      dirExists = true;
    }),
    openSync: vi.fn((path: string, flags: string | number) => {
      if (flags === "wx") {
        if (!dirExists) throw fsError("ENOENT");
        if (path in files) throw fsError("EEXIST");
        ops.push(`open ${path}`);
        files[path] = { content: "", mtimeMs: MTIME };
      } else {
        if (!(path in files)) throw fsError("ENOENT");
        if (files[path].symlink && (Number(flags) & O_NOFOLLOW) !== 0) {
          throw fsError("ELOOP");
        }
      }
      fds[nextFd] = { path, position: 0 };
      return nextFd++;
    }),
    writeFileSync: vi.fn((fd: number, content: string) => {
      ops.push(`write ${fds[fd].path}`);
      files[fds[fd].path].content = content;
    }),
    closeSync: vi.fn((fd: number) => {
      delete fds[fd];
    }),
    renameSync: vi.fn((from: string, to: string) => {
      if (!(from in files)) throw fsError("ENOENT");
      ops.push(`rename ${from} ${to}`);
      files[to] = files[from];
      delete files[from];
    }),
    rmSync: vi.fn((path: string) => {
      ops.push(`rm ${path}`);
      delete files[path];
    }),
    readdirSync: vi.fn(() =>
      Object.keys(files)
        .filter((p) => p.startsWith(`${DIR}${sep}`))
        .map((p) => ({
          name: p.slice(DIR.length + 1),
          isFile: () => !files[p].symlink && !files[p].fifo,
        }))
    ),
    lstatSync: vi.fn((path: string) => {
      if (!(path in files)) throw fsError("ENOENT");
      const entry = files[path];
      return {
        isFile: () => !entry.symlink && !entry.fifo && !entry.claimedSymlink,
        dev: 1,
        ino: entry.ino ?? 1,
      };
    }),
    fstatSync: vi.fn((fd: number) => {
      const entry = files[fds[fd].path];
      return {
        isFile: () => !entry.fifo && !entry.fstatFifo,
        size: Buffer.byteLength(entry.content),
        mtimeMs: entry.mtimeMs,
        dev: 1,
        ino: (entry.ino ?? 1) + (entry.swappedBeforeOpen ? 1 : 0),
      };
    }),
    readSync: vi.fn(
      (fd: number, buffer: Buffer, offset: number, length: number) => {
        const open = fds[fd];
        const bytes = Buffer.from(files[open.path].content);
        const n = bytes.copy(
          buffer,
          offset,
          open.position,
          open.position + length
        );
        open.position += n;
        return n;
      }
    ),
  };
  return {
    files,
    ops,
    fs,
    asFs: fs as unknown as SidecarFs,
    removeDir: () => {
      dirExists = false;
    },
  };
}

const sidecarCommand = (
  overrides: Partial<SidecarCommand> = {}
): SidecarCommand => ({
  command: "branchPush",
  lane: "dedicated-worker",
  phase: "waiting",
  ageMs: 42_000,
  startedAt: MTIME - 42_000,
  lockWaitWarned: true,
  highestLevel: 1,
  ...overrides,
});

const fileOf = (commands: unknown[], truncated = 0): Entry => ({
  content: JSON.stringify({ schemaVersion: 1, truncated, commands }),
  mtimeMs: MTIME,
});

function watched(
  command: string,
  wallMs: number,
  extra: Partial<WatchedCommand> = {}
): WatchedCommand {
  return {
    token: {},
    command,
    lane: "shared-worker",
    longRunning: false,
    dialogOpen: false,
    ageMs: wallMs,
    wallMs,
    phase: "waiting",
    eventCount: 0,
    details: () => ({
      lockHolderCandidates: [],
      files: "<1k",
      revisions: "<1k",
      branches: "<10",
    }),
    ...extra,
  };
}

function watchdog(mem: ReturnType<typeof memoryFs>, now = () => 1_000_000) {
  let inFlight: WatchedCommand[] = [];
  let tick: (() => void) | undefined;
  const log = { warn: vi.fn() };
  const sidecar = createInflightSidecar({
    dir: DIR,
    pid: PID,
    log,
    now,
    fs: mem.asFs,
    randomSuffix: () => SUFFIX,
  });
  const stuck = createStuckCommands({
    emit: () => {},
    nowIso: () => "2026-12-12T00:00:00.000Z",
    now,
    inFlight: () => inFlight,
    sidecar,
    every: (fn) => {
      tick = fn;
      return () => {};
    },
  });
  stuck.start();
  return {
    stuck,
    sidecar,
    log,
    setInFlight: (c: WatchedCommand[]) => {
      inFlight = c;
    },
    tick: () => tick?.(),
  };
}

const parsedFile = (mem: ReturnType<typeof memoryFs>, path = OWN_FILE) =>
  JSON.parse(mem.files[path].content) as {
    truncated: number;
    commands: SidecarCommand[];
  };

const ownCommands = (mem: ReturnType<typeof memoryFs>) =>
  parsedFile(mem).commands;

let scanCount = 0;
function scan(
  mem: ReturnType<typeof memoryFs>,
  // "production" leaves the pid check to the module's own process.kill adapter.
  isPidAlive: ((pid: number) => boolean) | "production" = () => false,
  pid = PID
) {
  const records: AbandonedCommandRecord[] = [];
  const log = { warn: vi.fn() };
  const suffix = (scanCount++).toString(16).padStart(16, "0");
  recordAbandonedCommands({
    dir: DIR,
    pid,
    emit: (r) => records.push(r),
    nowIso: () => "2026-12-12T00:00:00.000Z",
    log,
    isPidAlive: isPidAlive === "production" ? undefined : isPidAlive,
    fs: mem.asFs,
    randomSuffix: () => suffix,
  });
  return { records, log };
}

// Throws `code` for the first `times` calls, then behaves as before.
function failFirst(
  mock: {
    getMockImplementation(): unknown;
    mockImplementation(f: never): void;
  },
  code: string,
  times: number
) {
  const real = mock.getMockImplementation() as (...a: unknown[]) => unknown;
  let failures = 0;
  mock.mockImplementation(((...a: unknown[]) => {
    if (failures++ < times) throw fsError(code);
    return real(...a);
  }) as never);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("in-flight sidecar", () => {
  it("abandoned: writes only commands in flight for at least 5 s, atomically through an exclusive temp file", () => {
    const mem = memoryFs();
    const w = watchdog(mem);
    w.setInFlight([
      watched("branchList", 4_999),
      watched("branchPush", 5_000, {
        lockWaitWarned: { atMs: 5_000, lockKind: "repository" },
      }),
    ]);
    w.tick();

    expect(parsedFile(mem)).toEqual({
      schemaVersion: 1,
      truncated: 0,
      commands: [
        {
          command: "branchPush",
          lane: "shared-worker",
          phase: "waiting",
          ageMs: 5_000,
          startedAt: 995_000,
          lockWaitWarned: true,
        },
      ],
    });
    expect(mem.ops).toEqual([
      `open ${TEMP}`,
      `write ${TEMP}`,
      `rename ${TEMP} ${OWN_FILE}`,
    ]);
    expect(mem.fs.openSync).toHaveBeenCalledWith(TEMP, "wx", 0o600);
    expect(mem.fs.closeSync).toHaveBeenCalledTimes(1);
  });

  it("abandoned: creates the logs folder before the first write, once", () => {
    const mem = memoryFs();
    mem.removeDir();
    const w = watchdog(mem);
    w.setInFlight([watched("branchPush", 10_000)]);
    w.tick();
    w.tick();

    expect(ownCommands(mem).map((c) => c.command)).toEqual(["branchPush"]);
    expect(mem.fs.mkdirSync).toHaveBeenCalledTimes(1);
    expect(mem.fs.mkdirSync).toHaveBeenCalledWith(DIR, { recursive: true });
    expect(w.log.warn).not.toHaveBeenCalled();
  });

  it("abandoned: warns when the logs folder cannot be created and tries again on the next write", () => {
    const mem = memoryFs();
    mem.removeDir();
    failFirst(mem.fs.mkdirSync, "EACCES", 1);
    const w = watchdog(mem);
    w.setInFlight([watched("branchPush", 10_000)]);
    expect(() => w.tick()).not.toThrow();
    expect(mem.files[OWN_FILE]).toBeUndefined();
    expect(w.log.warn).toHaveBeenCalledTimes(1);

    w.tick();
    expect(mem.fs.mkdirSync).toHaveBeenCalledTimes(2);
    expect(ownCommands(mem).map((c) => c.command)).toEqual(["branchPush"]);
  });

  it("abandoned: holds the highest stuck level reached this tick", () => {
    const mem = memoryFs();
    const w = watchdog(mem);
    w.setInFlight([watched("branchList", 65_000)]);
    w.tick();
    expect(ownCommands(mem)[0].highestLevel).toBe(2);
  });

  it("abandoned: takes sleep off the age, as the stuck level does", () => {
    const mem = memoryFs();
    let t = 940_000;
    const w = watchdog(mem, () => t);
    w.stuck.suspend();
    t = 1_000_000;
    w.stuck.resume();
    w.setInFlight([watched("branchList", 70_000)]);
    w.tick();
    expect(ownCommands(mem)).toEqual([
      expect.objectContaining({ ageMs: 10_000, startedAt: 930_000 }),
    ]);
    expect(ownCommands(mem)[0]).not.toHaveProperty("highestLevel");
  });

  it("abandoned: writes nothing on a tick that runs before the resume event", () => {
    const mem = memoryFs();
    const w = watchdog(mem);
    w.setInFlight([watched("branchPush", 10_000)]);
    w.stuck.suspend();
    w.tick();
    expect(mem.files[OWN_FILE]).toBeUndefined();
    w.stuck.resume();
    w.tick();
    expect(ownCommands(mem).map((c) => c.command)).toEqual(["branchPush"]);
  });

  it("abandoned: is rewritten on each tick and removed once nothing qualifies", () => {
    const mem = memoryFs();
    const w = watchdog(mem);
    w.setInFlight([watched("branchPush", 10_000)]);
    w.tick();
    w.setInFlight([
      watched("branchPush", 20_000),
      watched("revisionCommit", 6_000),
    ]);
    w.tick();
    expect(ownCommands(mem).map((c) => c.command)).toEqual([
      "branchPush",
      "revisionCommit",
    ]);

    w.setInFlight([watched("branchList", 1_000)]);
    w.tick();
    expect(mem.files[OWN_FILE]).toBeUndefined();
    expect(mem.fs.writeFileSync).toHaveBeenCalledTimes(2);

    // Already gone: no further removal on idle ticks.
    const removals = mem.fs.rmSync.mock.calls.length;
    w.tick();
    expect(mem.fs.rmSync).toHaveBeenCalledTimes(removals);
  });

  it("abandoned: is removed at clean shutdown", () => {
    const mem = memoryFs();
    const w = watchdog(mem);
    w.setInFlight([watched("branchPush", 10_000)]);
    w.tick();
    w.sidecar.remove();
    expect(mem.files[OWN_FILE]).toBeUndefined();
  });

  it("abandoned: write and removal failures never throw and warn once per minute", () => {
    const mem = memoryFs();
    let t = 0;
    const w = watchdog(mem, () => t);
    mem.fs.openSync.mockImplementation(() => {
      throw fsError("EACCES");
    });
    mem.fs.rmSync.mockImplementation(() => {
      throw fsError("EBUSY");
    });
    w.setInFlight([watched("branchPush", 10_000)]);
    expect(() => {
      w.tick();
      t = 10_000;
      w.tick();
      w.sidecar.remove();
    }).not.toThrow();
    expect(w.log.warn).toHaveBeenCalledTimes(1);

    t = 70_000;
    w.tick();
    expect(w.log.warn).toHaveBeenCalledTimes(2);
  });

  it("abandoned: never writes through a link planted at the temp name, and keeps the previous file", () => {
    const mem = memoryFs();
    const w = watchdog(mem);
    w.setInFlight([watched("branchPush", 10_000)]);
    w.tick();
    const previous = mem.files[OWN_FILE].content;
    mem.files[TEMP] = { content: "target", mtimeMs: MTIME, symlink: true };

    w.setInFlight([watched("revisionCommit", 20_000)]);
    w.tick();

    expect(mem.files[TEMP]).toEqual({
      content: "target",
      mtimeMs: MTIME,
      symlink: true,
    });
    expect(mem.files[OWN_FILE].content).toBe(previous);
    expect(mem.fs.writeFileSync).toHaveBeenCalledTimes(1);
    expect(w.log.warn).toHaveBeenCalledTimes(1);
  });

  it("abandoned: names each temp file unpredictably by default", () => {
    const mem = memoryFs();
    const sidecar = createInflightSidecar({
      dir: DIR,
      pid: PID,
      log: { warn: vi.fn() },
      fs: mem.asFs,
    });
    sidecar.write([sidecarCommand()]);
    sidecar.write([sidecarCommand()]);
    const temps = mem.fs.openSync.mock.calls.map(([path]) => path);
    expect(temps).toHaveLength(2);
    for (const path of temps) {
      expect(path).toMatch(/[\\/]inflight-4242\.[0-9a-f]{16}\.tmp$/);
    }
    expect(temps[0]).not.toBe(temps[1]);
  });

  it.each(["EPERM", "EBUSY"])(
    "abandoned: retries a transient %s from rename",
    (code) => {
      const mem = memoryFs();
      const w = watchdog(mem);
      failFirst(mem.fs.renameSync, code, 3);
      w.setInFlight([watched("branchPush", 10_000)]);
      w.tick();

      expect(ownCommands(mem)).toHaveLength(1);
      expect(mem.fs.renameSync).toHaveBeenCalledTimes(4);
      expect(mem.files[TEMP]).toBeUndefined();
      expect(w.log.warn).not.toHaveBeenCalled();
    }
  );

  it("abandoned: gives up after three retries, keeping the previous file and removing the temp file", () => {
    const mem = memoryFs();
    const w = watchdog(mem);
    w.setInFlight([watched("branchPush", 10_000)]);
    w.tick();
    const previous = mem.files[OWN_FILE].content;
    mem.fs.renameSync.mockClear();
    mem.fs.renameSync.mockImplementation(() => {
      throw fsError("EPERM");
    });

    w.setInFlight([watched("revisionCommit", 20_000)]);
    w.tick();

    expect(mem.fs.renameSync).toHaveBeenCalledTimes(4);
    expect(mem.files[OWN_FILE].content).toBe(previous);
    expect(mem.files[TEMP]).toBeUndefined();
    expect(w.log.warn).toHaveBeenCalledTimes(1);
  });

  it.each(["writeFileSync", "closeSync"] as const)(
    "abandoned: a failing %s leaves no temp file, keeps the previous file and does not throw",
    (step) => {
      const mem = memoryFs();
      const w = watchdog(mem);
      w.setInFlight([watched("branchPush", 10_000)]);
      w.tick();
      const previous = mem.files[OWN_FILE].content;
      failFirst(mem.fs[step], "EIO", 1);
      mem.fs.closeSync.mockClear();

      w.setInFlight([watched("revisionCommit", 20_000)]);
      expect(() => w.tick()).not.toThrow();

      expect(mem.files[TEMP]).toBeUndefined();
      expect(mem.files[OWN_FILE].content).toBe(previous);
      expect(mem.fs.closeSync).toHaveBeenCalledTimes(1);
      expect(w.log.warn).toHaveBeenCalledTimes(1);
    }
  );

  it.each(["EPERM", "EBUSY"])(
    "abandoned: retries a transient %s from rm",
    (code) => {
      const mem = memoryFs();
      const w = watchdog(mem);
      w.setInFlight([watched("branchPush", 10_000)]);
      w.tick();
      failFirst(mem.fs.rmSync, code, 2);
      w.sidecar.remove();

      expect(mem.files[OWN_FILE]).toBeUndefined();
      expect(mem.fs.rmSync).toHaveBeenCalledTimes(3);
      expect(w.log.warn).not.toHaveBeenCalled();
    }
  );

  it("abandoned: a maximum-size command set stays under the cap, keeps the oldest and is read at the next launch", () => {
    const longest = [...LORE_COMMAND_NAMES].sort(
      (a, b) => b.length - a.length
    )[0];
    const commands: SidecarCommand[] = Array.from({ length: 5_000 }, (_, i) =>
      sidecarCommand({
        command: longest,
        lane: "revision-history-worker",
        phase: "streaming",
        ageMs: Number.MAX_SAFE_INTEGER - i,
        // Newest first, so keeping the oldest means reordering.
        startedAt: 1_765_000_000_000 + (5_000 - i) * 1_000.5,
        highestLevel: 4,
      })
    );
    const mem = memoryFs();
    const sidecar = createInflightSidecar({
      dir: DIR,
      pid: PID,
      log: { warn: vi.fn() },
      fs: mem.asFs,
      randomSuffix: () => SUFFIX,
    });
    sidecar.write(commands);

    const content = mem.files[OWN_FILE].content;
    expect(Buffer.byteLength(content)).toBeLessThanOrEqual(MAX_SIDECAR_BYTES);
    const file = parsedFile(mem);
    expect(file.truncated).toBeGreaterThan(0);
    expect(file.commands.length + file.truncated).toBe(5_000);
    const oldest = [...commands]
      .sort((a, b) => a.startedAt - b.startedAt)
      .slice(0, file.commands.length);
    expect(file.commands).toEqual(oldest);

    const { records, log } = scan(mem, () => false, PID + 1);
    expect(log.warn).not.toHaveBeenCalled();
    expect(records).toHaveLength(file.commands.length);
    expect(records[0].truncated).toBe(file.truncated);
    expect(records.slice(1).some((r) => "truncated" in r)).toBe(false);
    expect(mem.files[OWN_FILE]).toBeUndefined();
  });

  it("abandoned: the content holds no path or id", () => {
    const mem = memoryFs();
    const w = watchdog(mem);
    w.setInFlight([
      watched("branchPush", 10_000, {
        token: { id: "cmd-secret-id", root: ROOT },
        lockWaitWarned: { atMs: 5_000, lockKind: "repository" },
      }),
    ]);
    w.tick();
    const content = mem.files[OWN_FILE].content;
    expect(content).not.toContain(ROOT);
    expect(content).not.toContain("secret");
    expect(content).not.toContain(String(PID));
    expect(Object.keys(ownCommands(mem)[0]).sort()).toEqual([
      "ageMs",
      "command",
      "lane",
      "lockWaitWarned",
      "phase",
      "startedAt",
    ]);
  });
});

describe("abandoned commands at the next launch", () => {
  it("abandoned: records one abandonedCommand per command from a dead pid's file, then deletes it", () => {
    const dead = join(DIR, "inflight-77.json");
    const mem = memoryFs({
      [dead]: fileOf([
        sidecarCommand(),
        sidecarCommand({
          command: "branchList",
          lane: "shared-worker",
          lockWaitWarned: false,
          highestLevel: undefined,
        }),
      ]),
    });
    const isPidAlive = vi.fn(() => false);
    const { records, log } = scan(mem, isPidAlive);

    expect(isPidAlive).toHaveBeenCalledWith(77);
    expect(records).toEqual([
      {
        kind: "abandonedCommand",
        schemaVersion: 1,
        timestamp: "2026-12-12T00:00:00.000Z",
        command: "branchPush",
        lane: "dedicated-worker",
        phase: "waiting",
        ageMs: 42_000,
        startedAt: MTIME - 42_000,
        lockWaitWarned: true,
        highestLevel: 1,
        previousSessionEndedApproxAt: "2026-12-11T08:00:00.000Z",
      },
      {
        kind: "abandonedCommand",
        schemaVersion: 1,
        timestamp: "2026-12-12T00:00:00.000Z",
        command: "branchList",
        lane: "shared-worker",
        phase: "waiting",
        ageMs: 42_000,
        startedAt: MTIME - 42_000,
        lockWaitWarned: false,
        previousSessionEndedApproxAt: "2026-12-11T08:00:00.000Z",
      },
    ]);
    expect(Object.keys(mem.files)).toEqual([]);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("abandoned: claims the file by renaming it before opening it without following links", () => {
    const dead = join(DIR, "inflight-77.json");
    const mem = memoryFs({ [dead]: fileOf([sidecarCommand()]) });
    scan(mem);

    const [[from, claimed]] = mem.fs.renameSync.mock.calls;
    expect(from).toBe(dead);
    expect(claimed).toMatch(/[\\/]inflight-77\.claimed-4242-[0-9a-f]{16}$/);
    const [[opened, flags]] = mem.fs.openSync.mock.calls;
    expect(opened).toBe(claimed);
    expect(Number(flags) & O_NOFOLLOW).toBe(O_NOFOLLOW);
    expect(mem.ops.at(-1)).toBe(`rm ${claimed}`);
  });

  it("abandoned: of two instances starting at once, only one records the file", () => {
    const dead = join(DIR, "inflight-77.json");
    const mem = memoryFs({ [dead]: fileOf([sidecarCommand()]) });
    let second: ReturnType<typeof scan> | undefined;
    // Both list the folder before either claims; the second claims first.
    const first = scan(mem, (pid) => {
      if (pid === 77 && !second) second = scan(mem, () => false, PID + 1);
      return false;
    });

    expect([...first.records, ...(second?.records ?? [])]).toHaveLength(1);
    expect(first.records).toEqual([]);
    expect(first.log.warn).not.toHaveBeenCalled();
    expect(Object.keys(mem.files)).toEqual([]);
  });

  it("abandoned: leaves a live pid's file and this process's own file untouched", () => {
    const live = join(DIR, "inflight-78.json");
    const mem = memoryFs({
      [live]: fileOf([sidecarCommand()]),
      [OWN_FILE]: fileOf([sidecarCommand()]),
    });
    const isPidAlive = vi.fn((pid: number) => pid === 78);
    const { records } = scan(mem, isPidAlive);

    expect(records).toEqual([]);
    expect(isPidAlive).not.toHaveBeenCalledWith(PID);
    expect(mem.files[live]).toBeDefined();
    expect(mem.files[OWN_FILE]).toBeDefined();
    expect(mem.fs.openSync).not.toHaveBeenCalled();
    expect(mem.fs.renameSync).not.toHaveBeenCalled();
    expect(mem.fs.rmSync).not.toHaveBeenCalled();
  });

  describe("the production pid check", () => {
    const dead = join(DIR, "inflight-77.json");

    it("abandoned: treats EPERM from process.kill as alive and leaves the file", () => {
      const kill = vi.spyOn(process, "kill").mockImplementation(() => {
        throw fsError("EPERM");
      });
      const mem = memoryFs({ [dead]: fileOf([sidecarCommand()]) });
      const { records } = scan(mem, "production");

      expect(kill).toHaveBeenCalledWith(77, 0);
      expect(records).toEqual([]);
      expect(mem.files[dead]).toBeDefined();
      expect(mem.fs.renameSync).not.toHaveBeenCalled();
    });

    it("abandoned: treats ESRCH from process.kill as dead, records and deletes the file", () => {
      vi.spyOn(process, "kill").mockImplementation(() => {
        throw fsError("ESRCH");
      });
      const mem = memoryFs({ [dead]: fileOf([sidecarCommand()]) });
      const { records } = scan(mem, "production");

      expect(records).toHaveLength(1);
      expect(Object.keys(mem.files)).toEqual([]);
    });
  });

  it("abandoned: accepts the main-direct command names the timeline records", () => {
    const names = [
      "repositoryInfo",
      "storageOpen",
      "storageGet",
      "storageClose",
    ];
    const mem = memoryFs({
      [join(DIR, "inflight-77.json")]: fileOf(
        names.map((command) => sidecarCommand({ command, lane: "main-direct" }))
      ),
    });
    const { records, log } = scan(mem);
    expect(records.map((r) => r.command)).toEqual(names);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it.each([
    ["not JSON", "{"],
    [
      "the wrong schema",
      JSON.stringify({ schemaVersion: 2, truncated: 0, commands: [] }),
    ],
    [
      "missing the truncated count",
      JSON.stringify({ schemaVersion: 1, commands: [sidecarCommand()] }),
    ],
    [
      "an unknown lane",
      JSON.stringify({
        schemaVersion: 1,
        truncated: 0,
        commands: [sidecarCommand({ lane: "elsewhere" as never })],
      }),
    ],
    [
      "an unknown command name",
      JSON.stringify({
        schemaVersion: 1,
        truncated: 0,
        commands: [sidecarCommand({ command: "notALoreCommand" })],
      }),
    ],
    [
      "a command name carrying a path",
      JSON.stringify({
        schemaVersion: 1,
        truncated: 0,
        commands: [sidecarCommand({ command: ROOT })],
      }),
    ],
    [
      "a prototype name as command",
      JSON.stringify({
        schemaVersion: 1,
        truncated: 0,
        commands: [sidecarCommand({ command: "constructor" })],
      }),
    ],
    [
      "a level given as a string",
      JSON.stringify({
        schemaVersion: 1,
        truncated: 0,
        commands: [sidecarCommand({ highestLevel: "4" as never })],
      }),
    ],
    [
      "a level that is not a stuck level",
      JSON.stringify({
        schemaVersion: 1,
        truncated: 0,
        commands: [sidecarCommand({ highestLevel: 3 as never })],
      }),
    ],
    ["oversized", "x".repeat(MAX_SIDECAR_BYTES + 1)],
  ])(
    "abandoned: deletes a file that is %s with one warning",
    (_name, content) => {
      const bad = join(DIR, "inflight-79.json");
      const mem = memoryFs({ [bad]: { content, mtimeMs: MTIME } });
      const { records, log } = scan(mem);

      expect(records).toEqual([]);
      expect(Object.keys(mem.files)).toEqual([]);
      expect(log.warn).toHaveBeenCalledTimes(1);
    }
  );

  it("abandoned: deletes a claimed file that is no longer a regular file, without reading it", () => {
    const bad = join(DIR, "inflight-79.json");
    const mem = memoryFs({
      [bad]: { ...fileOf([sidecarCommand()]), fstatFifo: true },
    });
    const { records, log } = scan(mem);

    expect(records).toEqual([]);
    expect(mem.fs.readSync).not.toHaveBeenCalled();
    expect(Object.keys(mem.files)).toEqual([]);
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  it("abandoned: never opens or journals a claimed name that is a link", () => {
    const bad = join(DIR, "inflight-79.json");
    const mem = memoryFs({
      [bad]: { ...fileOf([sidecarCommand()]), claimedSymlink: true },
    });
    const { records, log } = scan(mem);

    expect(records).toEqual([]);
    expect(mem.fs.lstatSync).toHaveBeenCalledTimes(1);
    expect(mem.fs.openSync).not.toHaveBeenCalled();
    expect(Object.keys(mem.files)).toEqual([]);
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  it("abandoned: rejects an opened file whose dev and ino differ from the claimed name's", () => {
    const bad = join(DIR, "inflight-79.json");
    const mem = memoryFs({
      [bad]: { ...fileOf([sidecarCommand()]), swappedBeforeOpen: true },
    });
    const { records, log } = scan(mem);

    expect(records).toEqual([]);
    expect(mem.fs.openSync).toHaveBeenCalledTimes(1);
    expect(mem.fs.readSync).not.toHaveBeenCalled();
    expect(mem.fs.closeSync).toHaveBeenCalledTimes(1);
    expect(Object.keys(mem.files)).toEqual([]);
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  it("abandoned: ignores names not matching the pattern, invalid pids, links and non-regular files", () => {
    const names = [
      "inflight-80.json.tmp",
      "inflight-.json",
      "inflight-81.jsonl",
      "inflight-8a.json",
      "xinflight-82.json",
      "diagnostics-83.jsonl",
      "inflight-0.json",
      "inflight-087.json",
      "inflight-99999999999999999999.json",
      // Past INT32_MAX, which process.kill rejects rather than answers.
      "inflight-2147483648.json",
      `inflight-2147483648.${SUFFIX}.tmp`,
      `inflight-81.claimed-2147483648-${SUFFIX}`,
      "inflight-80.tmp",
      "inflight-80.0123.tmp",
      "inflight-80.claimed-81",
    ];
    const mem = memoryFs({
      ...Object.fromEntries(
        names.map((n) => [join(DIR, n), fileOf([sidecarCommand()])])
      ),
      [join(DIR, "inflight-84.json")]: {
        ...fileOf([sidecarCommand()]),
        symlink: true,
      },
      [join(DIR, "inflight-85.json")]: {
        ...fileOf([sidecarCommand()]),
        fifo: true,
      },
    });
    const isPidAlive = vi.fn(() => false);
    const { records } = scan(mem, isPidAlive);

    expect(records).toEqual([]);
    expect(isPidAlive).not.toHaveBeenCalled();
    expect(mem.fs.openSync).not.toHaveBeenCalled();
    expect(mem.fs.renameSync).not.toHaveBeenCalled();
    expect(mem.fs.rmSync).not.toHaveBeenCalled();
  });

  it("abandoned: accepts the largest pid process.kill can check", () => {
    const top = join(DIR, "inflight-2147483647.json");
    const mem = memoryFs({ [top]: fileOf([sidecarCommand()]) });
    const isPidAlive = vi.fn(() => true);
    scan(mem, isPidAlive);
    expect(isPidAlive).toHaveBeenCalledWith(2147483647);
  });

  it("abandoned: deletes temp and claimed files left by ended instances, keeping live ones", () => {
    const deadTemp = join(DIR, `inflight-90.${SUFFIX}.tmp`);
    const liveTemp = join(DIR, `inflight-91.${SUFFIX}.tmp`);
    const deadClaim = join(DIR, `inflight-70.claimed-92-${SUFFIX}`);
    const liveClaim = join(DIR, `inflight-70.claimed-93-${SUFFIX}`);
    const linkedTemp = join(DIR, `inflight-94.${SUFFIX}.tmp`);
    const mem = memoryFs({
      [deadTemp]: fileOf([]),
      [liveTemp]: fileOf([]),
      [deadClaim]: fileOf([sidecarCommand()]),
      [liveClaim]: fileOf([sidecarCommand()]),
      [linkedTemp]: { ...fileOf([]), symlink: true },
    });
    const { records } = scan(mem, (pid) => pid === 91 || pid === 93);

    expect(records).toEqual([]);
    expect(Object.keys(mem.files).sort()).toEqual(
      [liveTemp, liveClaim, linkedTemp].sort()
    );
    expect(mem.fs.openSync).not.toHaveBeenCalled();
  });

  it("abandoned: retries transient sharing violations while claiming and deleting", () => {
    const mem = memoryFs({
      [join(DIR, "inflight-77.json")]: fileOf([sidecarCommand()]),
    });
    failFirst(mem.fs.renameSync, "EPERM", 2);
    failFirst(mem.fs.rmSync, "EBUSY", 2);
    const { records, log } = scan(mem);

    expect(records).toHaveLength(1);
    expect(Object.keys(mem.files)).toEqual([]);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("abandoned: never throws when the folder or a file cannot be read", () => {
    const mem = memoryFs({
      [join(DIR, "inflight-85.json")]: fileOf([sidecarCommand()]),
    });
    mem.fs.fstatSync.mockImplementation(() => {
      throw fsError("EACCES");
    });
    mem.fs.rmSync.mockImplementation(() => {
      throw fsError("EPERM");
    });
    expect(() => scan(mem)).not.toThrow();

    mem.fs.renameSync.mockImplementation(() => {
      throw fsError("EACCES");
    });
    expect(() => scan(mem)).not.toThrow();

    mem.fs.readdirSync.mockImplementation(() => {
      throw fsError("ENOENT");
    });
    expect(() => scan(mem)).not.toThrow();
  });

  it("abandoned: records hold no path or id, even from a tampered file", () => {
    const mem = memoryFs({
      [join(DIR, "inflight-86.json")]: fileOf([
        { ...sidecarCommand(), root: ROOT, commandId: "cmd-secret-id" },
      ]),
    });
    const { records } = scan(mem);

    expect(records).toHaveLength(1);
    const text = JSON.stringify(records);
    expect(text).not.toContain(ROOT);
    expect(text).not.toContain("secret");
    expect(text).not.toContain(DIR);
    expect(text).not.toContain("86");
  });
});
