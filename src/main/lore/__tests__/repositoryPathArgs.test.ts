// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

// The renderer (and, through it, any plugin) names the files to lock, so every
// refusal below is a containment check: a lock path that escaped the
// repository would hand lorelib an arbitrary path on the user's machine.
// The acceptance side matters just as much — a repo-relative path must reach
// lorelib absolute, or it is resolved against the process cwd and the lock
// fails with "invalid path".

import { mkdir, mkdtemp, rm, symlink, writeFile } from "fs/promises";
import { tmpdir } from "os";
import path from "path";

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { InvokeArguments } from "@shared/invoke";
import type { IpcMainInvokeEvent } from "electron";

vi.mock("@lore-vcs/sdk", () => ({
  lore: { logConfigure: vi.fn(), shutdown: vi.fn() },
}));

vi.mock("electron", () => ({
  app: { getPath: () => "/tmp/logs" },
}));

vi.mock("electron-log", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("../../utils/broadcastEventToViews", () => ({
  broadCastEventToViews: vi.fn(),
}));

const { runInWorkerMock } = vi.hoisted(() => ({
  runInWorkerMock: vi.fn(),
}));

vi.mock("../loreWorkerManager", () => ({
  runInWorker: runInWorkerMock,
  cancel: vi.fn(),
  recycleWorkers: vi.fn(),
  shutdownLoreWorker: vi.fn(),
  warmupLoreWorker: vi.fn(),
}));

vi.mock("../../fs/cloneTargets", () => ({
  beginCloneAttempt: vi.fn(),
  endCloneAttempt: vi.fn(),
}));

// Main's temp directory, which fs.ts creates per repository. Mocked so a test
// owns the directory fileWrite's output is confined to.
const { getTmpFilesDirMock } = vi.hoisted(() => ({
  getTmpFilesDirMock: vi.fn<() => string>(),
}));

vi.mock("../../fs/tmpFilesDir", () => ({
  getTmpFilesDir: getTmpFilesDirMock,
}));

const { lore } = await import("@lore-vcs/sdk");
const { initLoreIPC } = await import("../lore");
const { commandPathArgs, resolveRepositoryPathArgs } =
  await import("../repositoryPathArgs");
const { LORE_COMMAND_NAMES } = await import("../../lore-allowlist");
const { broadCastEventToViews } =
  await import("../../utils/broadcastEventToViews");
const { clearRealpathRootCache } =
  await import("../../utils/resolveInsideDirectory");

const RELATIVE = "SourceArt/Characters/Hero/Meshes/SM_Hero_Canteen.glb";

let root: string;
let outside: string;
let tmpFiles: string;

// The roots main owns, as the LORE_INVOKE handler passes them in. Never the
// renderer's: see loreInvokePolicy.
const roots = () => ({ repositoryRoot: root, tempRoot: tmpFiles });

async function* noEvents() {
  yield { tag: LoreEventTag.COMPLETE, data: { status: 0 } };
}

function makeArgs(overrides: Partial<InvokeArguments>): InvokeArguments {
  return {
    commandId: "cmd-1",
    loreLibCall: "fileStage" as InvokeArguments["loreLibCall"],
    loreLibArgs: {},
    repositoryPath: root,
    ...overrides,
  };
}

// The LORE_INVOKE handler, with the lock SDK methods stubbed so a dispatch is
// observable and a refusal provably dispatches nothing.
function mountHandler(): (
  event: IpcMainInvokeEvent,
  args: InvokeArguments
) => Promise<unknown> {
  const ipcMain = { handle: vi.fn(), on: vi.fn() };
  vi.mocked(broadCastEventToViews).mockReturnValue(vi.fn());
  initLoreIPC(
    ipcMain as unknown as Electron.IpcMain,
    () => [],
    () => root
  );
  return ipcMain.handle.mock.calls[0][1];
}

function sdkEvent(): IpcMainInvokeEvent {
  const sender = { id: 1, isDestroyed: () => false, send: vi.fn() };
  return { sender } as unknown as IpcMainInvokeEvent;
}

beforeEach(async () => {
  vi.clearAllMocks();
  // Each case gets a fresh root; the module-level cache would otherwise keep
  // the previous one's realpath.
  clearRealpathRootCache();
  const work = await mkdtemp(path.join(tmpdir(), "lore-lock-paths-"));
  root = path.join(work, "repo");
  outside = path.join(work, "outside");
  tmpFiles = path.join(work, "tmp-files");
  await mkdir(path.join(root, "SourceArt/Characters/Hero/Meshes"), {
    recursive: true,
  });
  await mkdir(path.join(root, ".lore"), { recursive: true });
  await mkdir(outside, { recursive: true });
  await mkdir(tmpFiles, { recursive: true });
  await writeFile(path.join(root, RELATIVE), "mesh");
  await writeFile(path.join(root, ".lore", "config"), "metadata");
  await writeFile(path.join(outside, "secret.txt"), "not yours");
  // Lexically inside each root, really outside it: the symlink-escape case
  // every path-bearing field has to refuse.
  await symlink(outside, path.join(root, "escape"));
  await symlink(outside, path.join(tmpFiles, "escape"));
  getTmpFilesDirMock.mockReturnValue(tmpFiles);

  for (const method of ["fileStage", "fileUnstage", "fileHistory"] as const) {
    vi.mocked(lore)[method] = vi
      .fn()
      .mockReturnValue({ asyncIter: () => noEvents() });
  }
  runInWorkerMock.mockResolvedValue({ status: 0 });
});

afterEach(async () => {
  await rm(path.dirname(root), { recursive: true, force: true });
});

describe("resolveRepositoryPathArgs", () => {
  it("makes a repository-relative lock path absolute inside the repository", async () => {
    const resolved = await resolveRepositoryPathArgs(
      makeArgs({ loreLibArgs: { paths: [RELATIVE] } }),
      roots()
    );

    expect(resolved.loreLibArgs).toEqual({
      paths: [path.join(root, RELATIVE)],
    });
  });

  it("keeps an absolute path that is already inside the repository", async () => {
    const absolute = path.join(root, RELATIVE);

    const resolved = await resolveRepositoryPathArgs(
      makeArgs({ loreLibArgs: { paths: [absolute] } }),
      roots()
    );

    expect(resolved.loreLibArgs).toEqual({ paths: [absolute] });
  });

  // lorelib takes paths literally, so a `%XX` sequence is part of the name:
  // decoding it would stage, lock or reset a different file.
  it("passes a file literally named with a %XX sequence through undecoded", async () => {
    await writeFile(path.join(root, "a%20b.txt"), "literal");

    const resolved = await resolveRepositoryPathArgs(
      makeArgs({
        loreLibCall: "fileStage" as InvokeArguments["loreLibCall"],
        loreLibArgs: { paths: ["a%20b.txt"] },
      }),
      roots()
    );

    expect(resolved.loreLibArgs).toEqual({
      paths: [path.join(root, "a%20b.txt")],
    });
  });

  it("reads an encoded separator as part of a filename, not as traversal", async () => {
    const resolved = await resolveRepositoryPathArgs(
      makeArgs({ loreLibArgs: { paths: ["..%2Foutside%2Fsecret.txt"] } }),
      roots()
    );

    expect(resolved.loreLibArgs).toEqual({
      paths: [path.join(root, "..%2Foutside%2Fsecret.txt")],
    });
  });

  it("resolves a lock on a path this working copy has not materialized", async () => {
    const resolved = await resolveRepositoryPathArgs(
      makeArgs({ loreLibArgs: { paths: ["SourceArt/NotSyncedYet.glb"] } }),
      roots()
    );

    expect(resolved.loreLibArgs).toEqual({
      paths: [path.join(root, "SourceArt/NotSyncedYet.glb")],
    });
  });

  it("leaves the other lock arguments untouched", async () => {
    const resolved = await resolveRepositoryPathArgs(
      makeArgs({
        loreLibCall: "fileUnstage" as InvokeArguments["loreLibCall"],
        loreLibArgs: { paths: [RELATIVE], branch: "main", owner: "u-me" },
      }),
      roots()
    );

    expect(resolved.loreLibArgs).toEqual({
      paths: [path.join(root, RELATIVE)],
      branch: "main",
      owner: "u-me",
    });
  });

  it("roots both sides of a revision move even if the old path is gone", async () => {
    const resolved = await resolveRepositoryPathArgs(
      makeArgs({
        loreLibCall: "revisionDiff" as InvokeArguments["loreLibCall"],
        loreLibArgs: { paths: ["old.ts", "new.ts"] },
      }),
      roots()
    );
    expect(resolved.loreLibArgs).toEqual({
      paths: [path.join(root, "old.ts"), path.join(root, "new.ts")],
    });
  });
  it("translates fileHistory's single path the same way", async () => {
    const resolved = await resolveRepositoryPathArgs(
      makeArgs({
        loreLibCall: "fileHistory" as InvokeArguments["loreLibCall"],
        loreLibArgs: { path: RELATIVE },
      }),
      roots()
    );

    expect(resolved.loreLibArgs).toEqual({ path: path.join(root, RELATIVE) });
  });

  // The host's own lock list asks for every lock, naming no path.
  it("passes a pathless fileHistory through unchanged", async () => {
    const args = makeArgs({
      loreLibCall: "fileHistory" as InvokeArguments["loreLibCall"],
      loreLibArgs: {},
    });

    expect(await resolveRepositoryPathArgs(args, roots())).toBe(args);
  });

  it("passes calls that name no working-copy path through unchanged", async () => {
    const args = makeArgs({
      loreLibCall: "branchList" as InvokeArguments["loreLibCall"],
      loreLibArgs: { paths: ["../anywhere"] },
    });

    expect(await resolveRepositoryPathArgs(args, roots())).toBe(args);
  });

  it("[mine-scope] passes revisionGraphBranchList through unchanged", async () => {
    const args = makeArgs({
      loreLibCall: "revisionGraphBranchList" as InvokeArguments["loreLibCall"],
      loreLibArgs: { store: { handleId: 3 }, repository: "repo-id" },
    });

    expect(await resolveRepositoryPathArgs(args, roots())).toBe(args);
  });

  // The root is main's, so an empty one means main has nothing loaded — not
  // that the renderer forgot to name a repository.
  it("refuses a lock with no repository open", async () => {
    await expect(
      resolveRepositoryPathArgs(
        makeArgs({ loreLibArgs: { paths: [RELATIVE] } }),
        { repositoryRoot: "", tempRoot: tmpFiles }
      )
    ).rejects.toThrow("no repository is open");
  });

  it("resolves a list longer than one check batch, in order", async () => {
    const names = Array.from({ length: 150 }, (_, i) => `missing/f${i}.txt`);

    const resolved = await resolveRepositoryPathArgs(
      makeArgs({ loreLibArgs: { paths: names } }),
      roots()
    );

    expect(resolved.loreLibArgs).toEqual({
      paths: names.map((name) => path.join(root, name)),
    });
  });

  it("refuses the whole list when a path in a later batch escapes", async () => {
    const names = Array.from({ length: 150 }, (_, i) => `missing/f${i}.txt`);
    names.push("escape/secret.txt");

    await expect(
      resolveRepositoryPathArgs(
        makeArgs({ loreLibArgs: { paths: names } }),
        roots()
      )
    ).rejects.toThrow("fileStage:");
  });

  // Validated against main's root, never the caller's: a path inside the root
  // the renderer claims but outside the one main loaded is an escape.
  it("refuses a path inside the caller's root but outside main's", async () => {
    await expect(
      resolveRepositoryPathArgs(
        makeArgs({
          repositoryPath: outside,
          loreLibArgs: { paths: [path.join(outside, "secret.txt")] },
        }),
        roots()
      )
    ).rejects.toThrow("fileStage:");
  });
});

// The post-write refresh sends repository-relative `paths`; lorelib resolves
// those against the process cwd, so they must reach it absolute.
describe("repositoryStatus paths", () => {
  const status = (loreLibArgs: Record<string, unknown>) =>
    resolveRepositoryPathArgs(
      makeArgs({
        loreLibCall: "repositoryStatus" as InvokeArguments["loreLibCall"],
        loreLibArgs,
      }),
      roots()
    );

  it("scoped status: makes relative paths absolute inside the repository", async () => {
    const resolved = await status({
      staged: true,
      local: true,
      paths: [RELATIVE, "perf-many/f1.txt"],
    });

    expect(resolved.loreLibArgs).toEqual({
      staged: true,
      local: true,
      paths: [path.join(root, RELATIVE), path.join(root, "perf-many/f1.txt")],
    });
  });

  // Staging a deletion triggers this refresh with the deleted file's path.
  it("scoped status: rewrites a missing file to its absolute path", async () => {
    const resolved = await status({
      staged: true,
      paths: ["Gone/deleted.txt"],
    });

    expect(resolved.loreLibArgs).toEqual({
      staged: true,
      paths: [path.join(root, "Gone/deleted.txt")],
    });
  });

  it("scoped status: accepts the repository root itself", async () => {
    const resolved = await status({ staged: true, paths: [root] });

    expect(resolved.loreLibArgs).toEqual({ staged: true, paths: [root] });
  });

  // Refusals and absolute-inside acceptance come from the per-mode schema
  // suite below, which covers repositoryStatus.paths in `repository` mode.
  it("scoped status: leaves a repo-wide read alone", async () => {
    const args = makeArgs({
      loreLibCall: "repositoryStatus" as InvokeArguments["loreLibCall"],
      loreLibArgs: { staged: true },
    });

    expect(await resolveRepositoryPathArgs(args, roots())).toBe(args);
  });
});

// fileWrite is the one call that names a destination outside the repository:
// the source comes out of the repository at a revision, the output goes into
// main's temp directory for the renderer to read back. An unconfined output is
// an arbitrary file write with repository content as its payload.
describe("fileWrite paths", () => {
  const OUTPUT = "0f1e2d3c";

  function writeArgs(
    loreLibArgs: Record<string, unknown>,
    overrides: Partial<InvokeArguments> = {}
  ): InvokeArguments {
    return makeArgs({
      loreLibCall: "fileWrite" as InvokeArguments["loreLibCall"],
      loreLibArgs,
      ...overrides,
    });
  }

  it("resolves the source inside the repository and the output inside the temp directory", async () => {
    const resolved = await resolveRepositoryPathArgs(
      writeArgs({
        path: RELATIVE,
        output: path.join(tmpFiles, OUTPUT),
        revision: "r1",
      }),
      roots()
    );

    expect(resolved.loreLibArgs).toEqual({
      path: path.join(root, RELATIVE),
      output: path.join(tmpFiles, OUTPUT),
      revision: "r1",
    });
  });

  it.each([
    ["an absolute path elsewhere", "/etc/cron.d/evil"],
    ["a traversal out of the temp directory", "../../evil"],
  ])("refuses an output that is %s", async (_label, output) => {
    await expect(
      resolveRepositoryPathArgs(writeArgs({ path: RELATIVE, output }), roots())
    ).rejects.toThrow("fileWrite:");
  });

  it("refuses an output inside another repository's temp directory", async () => {
    await expect(
      resolveRepositoryPathArgs(
        writeArgs({
          path: RELATIVE,
          output: path.join(outside, "stolen.glb"),
        }),
        roots()
      )
    ).rejects.toThrow("fileWrite:");
  });

  it("refuses a source outside the repository", async () => {
    await expect(
      resolveRepositoryPathArgs(
        writeArgs({
          path: path.join(outside, "secret.txt"),
          output: path.join(tmpFiles, OUTPUT),
        }),
        roots()
      )
    ).rejects.toThrow("fileWrite:");
  });

  it("refuses a source inside repository metadata", async () => {
    await expect(
      resolveRepositoryPathArgs(
        writeArgs({
          path: ".lore/config",
          output: path.join(tmpFiles, OUTPUT),
        }),
        roots()
      )
    ).rejects.toThrow("fileWrite:");
  });

  // address takes precedence over path in the SDK, so a call may name no
  // repository path at all — the output still has to land in the temp dir.
  it("still confines the output when the source is an address", async () => {
    await expect(
      resolveRepositoryPathArgs(
        writeArgs({ address: "abc123", output: "/etc/cron.d/evil" }),
        roots()
      )
    ).rejects.toThrow("fileWrite:");
  });

  it("refuses an output when main has no temp directory", async () => {
    await expect(
      resolveRepositoryPathArgs(
        writeArgs({ path: RELATIVE, output: path.join(tmpFiles, OUTPUT) }),
        { repositoryRoot: root, tempRoot: "" }
      )
    ).rejects.toThrow("no temporary directory is open");
  });

  it("dispatches both absolute paths to lorelib", async () => {
    vi.mocked(lore).fileWrite = vi
      .fn()
      .mockReturnValue({ asyncIter: () => noEvents() });
    const handler = mountHandler();

    await handler(
      sdkEvent(),
      writeArgs({ path: RELATIVE, output: OUTPUT, revision: "r1" })
    );

    expect(vi.mocked(lore).fileWrite.mock.calls[0][1]).toEqual({
      path: path.join(root, RELATIVE),
      output: path.join(tmpFiles, OUTPUT),
      revision: "r1",
    });
  });

  it("refuses an escaping output without reaching lorelib", async () => {
    vi.mocked(lore).fileWrite = vi
      .fn()
      .mockReturnValue({ asyncIter: () => noEvents() });
    const handler = mountHandler();

    await expect(
      handler(
        sdkEvent(),
        writeArgs({ path: RELATIVE, output: "/etc/cron.d/evil" })
      )
    ).rejects.toThrow("fileWrite:");

    expect(vi.mocked(lore).fileWrite).not.toHaveBeenCalled();
  });
});

describe("lock paths the LORE_INVOKE handler refuses", () => {
  it.each([
    ["a parent-relative path", "../outside/secret.txt"],
    ["a deeply traversing path", "SourceArt/../../../../etc/passwd"],
    ["an absolute path outside the repository", "/etc/passwd"],
    ["a path with a null byte", "SourceArt/a.glb\0.png"],
    ["repository metadata", ".lore/config"],
    ["a non-string path", 42],
  ])("refuses %s without calling lorelib", async (_label, bad) => {
    const handler = mountHandler();

    await expect(
      handler(sdkEvent(), makeArgs({ loreLibArgs: { paths: [bad] } }))
    ).rejects.toThrow(/fileStage:/);

    expect(vi.mocked(lore).fileStage).not.toHaveBeenCalled();
  });

  it("refuses the whole call when only one of several paths escapes", async () => {
    const handler = mountHandler();

    await expect(
      handler(
        sdkEvent(),
        makeArgs({
          loreLibArgs: { paths: [RELATIVE, "../outside/secret.txt"] },
        })
      )
    ).rejects.toThrow(/fileStage:/);

    expect(vi.mocked(lore).fileStage).not.toHaveBeenCalled();
  });

  // Lexically inside the repository, really outside it (the `escape` symlink
  // the fixture plants in each root).
  it("refuses a path reached through a symlink that leaves the repository", async () => {
    const handler = mountHandler();

    await expect(
      handler(
        sdkEvent(),
        makeArgs({ loreLibArgs: { paths: ["escape/secret.txt"] } })
      )
    ).rejects.toThrow(/fileStage:/);

    expect(vi.mocked(lore).fileStage).not.toHaveBeenCalled();
  });

  it("refuses an unlock that escapes, leaving the lock in place", async () => {
    const handler = mountHandler();

    await expect(
      handler(
        sdkEvent(),
        makeArgs({
          loreLibCall: "fileUnstage" as InvokeArguments["loreLibCall"],
          loreLibArgs: { paths: ["../outside/secret.txt"] },
        })
      )
    ).rejects.toThrow(/fileUnstage:/);

    expect(vi.mocked(lore).fileUnstage).not.toHaveBeenCalled();
  });

  it("refuses a query path that escapes without reaching lorelib", async () => {
    const handler = mountHandler();

    await expect(
      handler(
        sdkEvent(),
        makeArgs({
          loreLibCall: "fileHistory" as InvokeArguments["loreLibCall"],
          loreLibArgs: { path: "../outside/secret.txt" },
        })
      )
    ).rejects.toThrow(/fileHistory:/);

    expect(vi.mocked(lore).fileHistory).not.toHaveBeenCalled();
    expect(runInWorkerMock).not.toHaveBeenCalled();
  });
});

describe("lock paths the LORE_INVOKE handler dispatches", () => {
  it("hands lorelib an absolute path for an acquire", async () => {
    const handler = mountHandler();

    await handler(sdkEvent(), makeArgs({ loreLibArgs: { paths: [RELATIVE] } }));

    expect(vi.mocked(lore).fileStage).toHaveBeenCalledTimes(1);
    expect(vi.mocked(lore).fileStage.mock.calls[0][1]).toEqual({
      paths: [path.join(root, RELATIVE)],
    });
  });

  it("hands lorelib an absolute path for a release", async () => {
    const handler = mountHandler();

    await handler(
      sdkEvent(),
      makeArgs({
        loreLibCall: "fileUnstage" as InvokeArguments["loreLibCall"],
        loreLibArgs: { paths: [RELATIVE] },
      })
    );

    expect(vi.mocked(lore).fileUnstage.mock.calls[0][1]).toEqual({
      paths: [path.join(root, RELATIVE)],
    });
  });

  // The headline case the schema exists for: a pinned write whose paths the
  // caller chose. The repository is main's, but the path was not.
  it("refuses a fileStage path outside the repository without reaching lorelib", async () => {
    vi.mocked(lore).fileStage = vi
      .fn()
      .mockReturnValue({ asyncIter: () => noEvents() });
    const handler = mountHandler();

    await expect(
      handler(
        sdkEvent(),
        makeArgs({
          loreLibCall: "fileStage" as InvokeArguments["loreLibCall"],
          loreLibArgs: { paths: [path.join(outside, "secret.txt")] },
        })
      )
    ).rejects.toThrow("fileStage:");

    expect(vi.mocked(lore).fileStage).not.toHaveBeenCalled();
  });

  it("hands lorelib an absolute fileStage path", async () => {
    vi.mocked(lore).fileStage = vi
      .fn()
      .mockReturnValue({ asyncIter: () => noEvents() });
    const handler = mountHandler();

    await handler(
      sdkEvent(),
      makeArgs({
        loreLibCall: "fileStage" as InvokeArguments["loreLibCall"],
        loreLibArgs: { paths: [RELATIVE], scan: true },
      })
    );

    expect(vi.mocked(lore).fileStage.mock.calls[0][1]).toEqual({
      paths: [path.join(root, RELATIVE)],
      scan: true,
    });
  });
});

// Every path-bearing field of every allow-listed command, derived from the
// schema rather than hand-picked: a command added to the allow-list with a new
// path field is covered here the moment it is declared, and one declared with
// the wrong field name shows up as an uncovered escape.
describe("the path-arg schema", () => {
  type Mode = "repository" | "repositoryRelative" | "temp";
  interface SchemaField {
    call: string;
    field: string;
    mode: Mode;
  }

  const schemaFields: SchemaField[] = LORE_COMMAND_NAMES.flatMap((call) => {
    const schema = commandPathArgs(call);
    return [
      ...(schema.repository ?? []).map((field) => ({
        call,
        field,
        mode: "repository" as Mode,
      })),
      ...(schema.repositoryRelative ?? []).map((field) => ({
        call,
        field,
        mode: "repositoryRelative" as Mode,
      })),
      ...(schema.temp ?? []).map((field) => ({
        call,
        field,
        mode: "temp" as Mode,
      })),
    ];
  });

  it("declares path fields for the commands that take them", () => {
    // A floor, not an assertion about the exact count: it fails loudly if a
    // refactor empties the schema, which would make every case below vacuous.
    expect(schemaFields.length).toBeGreaterThan(15);
  });

  it("is exhaustive over the allow-list", () => {
    // The `satisfies Record<LoreCommandName, …>` in the module is the real
    // guarantee; this catches a lookup that stopped finding entries.
    for (const call of LORE_COMMAND_NAMES) {
      expect(commandPathArgs(call), call).toBeDefined();
    }
  });

  it("answers nothing for a name that is not a command", () => {
    for (const name of ["__proto__", "constructor", "notARealLoreCommand"]) {
      expect(commandPathArgs(name)).toEqual({});
    }
  });

  describe.each(schemaFields)("$call.$field ($mode)", (schemaField) => {
    const { call, field, mode } = schemaField;
    const fieldRoot = () => (mode === "temp" ? tmpFiles : root);
    // The temp directory holds no version-control metadata to protect, and the
    // mode is the only one that resolves against a root other than the
    // repository.
    const refusesMetadata = mode !== "temp";
    // Repository-relative fields are checked and handed on untouched; the rest
    // are rewritten to the absolute path that was checked.
    const rewrites = mode !== "repositoryRelative";

    const resolve = (value: unknown) =>
      resolveRepositoryPathArgs(
        makeArgs({
          loreLibCall: call as InvokeArguments["loreLibCall"],
          loreLibArgs: { [field]: value },
        }),
        roots()
      );

    const resolvedValue = async (value: unknown): Promise<unknown> =>
      ((await resolve(value)).loreLibArgs as Record<string, unknown>)[field];

    it("accepts a root-relative path, as a string and in an array", async () => {
      const relative = mode === "temp" ? "0f1e2d3c" : RELATIVE;
      const expected = rewrites ? path.join(fieldRoot(), relative) : relative;

      expect(await resolvedValue(relative)).toEqual(expected);
      expect(await resolvedValue([relative])).toEqual([expected]);
    });

    it("accepts an absolute path already inside the root", async () => {
      const relative = mode === "temp" ? "0f1e2d3c" : RELATIVE;
      const absolute = path.join(fieldRoot(), relative);

      expect(await resolvedValue(absolute)).toEqual(absolute);
      expect(await resolvedValue([absolute])).toEqual([absolute]);
    });

    it.each([
      ["a parent-relative path", "../outside/secret.txt"],
      ["a deeply traversing path", "SourceArt/../../../../etc/passwd"],
      ["an absolute path elsewhere", "/etc/passwd"],
      ["a path with a null byte", "SourceArt/a.glb\0.png"],
      ["a non-string path", 42],
    ])("refuses %s", async (_label, bad) => {
      await expect(resolve(bad)).rejects.toThrow(`${call}:`);
      await expect(resolve([bad])).rejects.toThrow(`${call}:`);
    });

    it("refuses a path inside the other root", async () => {
      const elsewhere =
        mode === "temp"
          ? path.join(root, RELATIVE)
          : path.join(tmpFiles, "stolen");

      await expect(resolve(elsewhere)).rejects.toThrow(`${call}:`);
    });

    it("refuses the whole call when one entry of an array escapes", async () => {
      const good = mode === "temp" ? "0f1e2d3c" : RELATIVE;

      await expect(resolve([good, "../outside/secret.txt"])).rejects.toThrow(
        `${call}:`
      );
    });

    // Lexically inside the root, really outside it. The symlink is created per
    // test by the shared beforeEach's fixture, so each root has one.
    it("refuses a path reached through an escaping symlink", async () => {
      await expect(resolve("escape/secret.txt")).rejects.toThrow(`${call}:`);
    });

    it(
      refusesMetadata
        ? "refuses version-control metadata"
        : "has no metadata to refuse",
      async () => {
        if (!refusesMetadata) {
          // The temp directory is not a repository; `.lore` there is an
          // ordinary name and must stay usable.
          expect(await resolvedValue(".lore/config")).toEqual(
            path.join(fieldRoot(), ".lore/config")
          );
          return;
        }
        await expect(resolve(".lore/config")).rejects.toThrow(`${call}:`);
        await expect(resolve(".urc/config")).rejects.toThrow(`${call}:`);
        await expect(resolve("nested/.git/config")).rejects.toThrow(`${call}:`);
      }
    );

    // An absent field is the only "not given": the call goes through untouched,
    // by reference.
    it("passes the call through when the field is absent", async () => {
      const args = makeArgs({
        loreLibCall: call as InvokeArguments["loreLibCall"],
        loreLibArgs: { [field]: undefined },
      });

      expect(await resolveRepositoryPathArgs(args, roots())).toBe(args);
    });

    // Not read as the SDK's "empty means all / means the root": a caller that
    // means all omits the field, so an unusable value is refused rather than
    // guessed at.
    it.each([
      ["null", null],
      ["an empty string", ""],
    ])("refuses a field set to %s", async (_label, value) => {
      await expect(resolve(value)).rejects.toThrow(`${call}:`);
    });

    it("refuses the call when the root it needs is not open", async () => {
      const value = mode === "temp" ? "0f1e2d3c" : RELATIVE;
      const missing =
        mode === "temp"
          ? { repositoryRoot: root, tempRoot: "" }
          : { repositoryRoot: "", tempRoot: tmpFiles };
      const refusal =
        mode === "temp"
          ? "no temporary directory is open"
          : "no repository is open";

      await expect(
        resolveRepositoryPathArgs(
          makeArgs({
            loreLibCall: call as InvokeArguments["loreLibCall"],
            loreLibArgs: { [field]: value },
          }),
          missing
        )
      ).rejects.toThrow(refusal);
    });
  });
});
