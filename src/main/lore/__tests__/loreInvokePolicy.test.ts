// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Both halves of a LORE_INVOKE arrive from the renderer — which command to run
// and which repository to run it against — and plugins share the renderer's
// window.api. So each case below is a containment check: what a compromised
// caller gets when it names a command we never exposed, or aims one we did at a
// repository main never opened.

import { mkdir, mkdtemp, rm, symlink } from "fs/promises";
import { tmpdir } from "os";
import path from "path";

import log from "electron-log";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { InvokeArguments } from "@shared/invoke";

vi.mock("electron-log", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const { enforceLoreInvokePolicy, loreRootClass } =
  await import("../loreInvokePolicy");
const { evictVerifiedRoot } = await import("../../utils/repositoryRoot");

let work: string;
let loaded: string;
let other: string;
let plain: string;

// Default: no SDK fallback for a markerless path, matching every case below
// except the dedicated "virtualized repository" describe block.
const isRepositoryMock = vi.fn(async (_repoPath: string) => false);

function makeArgs(overrides: Partial<InvokeArguments> = {}): InvokeArguments {
  return {
    commandId: "cmd-1",
    loreLibCall: "fileStage" as InvokeArguments["loreLibCall"],
    loreLibArgs: {},
    repositoryPath: loaded,
    ...overrides,
  };
}

const policed = (
  overrides: Partial<InvokeArguments>,
  loadedRoot = loaded
): Promise<InvokeArguments> =>
  enforceLoreInvokePolicy(makeArgs(overrides), loadedRoot, isRepositoryMock);

beforeEach(async () => {
  vi.clearAllMocks();
  isRepositoryMock.mockReset();
  isRepositoryMock.mockResolvedValue(false);
  work = await mkdtemp(path.join(tmpdir(), "lore-invoke-policy-"));
  loaded = path.join(work, "Loaded");
  other = path.join(work, "Other");
  plain = path.join(work, "notes");
  await mkdir(path.join(loaded, ".lore"), { recursive: true });
  await mkdir(path.join(other, ".urc"), { recursive: true });
  await mkdir(plain, { recursive: true });
});

afterEach(async () => {
  await rm(work, { recursive: true, force: true });
});

describe("loreRootClass", () => {
  it.each([
    "fileStage",
    "fileUnstage",
    "fileReset",
    "fileObliterate",
    "fileWrite",
    "fileDirty",
    "revisionCommit",
    "revisionAmend",
    "revisionSync",
    "branchReset",
    "branchSwitch",
    "branchPush",
    "branchMergeStart",
    "lockFileAcquire",
    "lockFileRelease",
    "lockFileQuery",
    "repositoryInstanceDelete",
    "repositoryInstanceMove",
  ])("pins %s to the loaded repository", (call) => {
    expect(loreRootClass(call)).toBe("repository-pinned");
  });

  // Enumerated, not inferred: every one of these is issued by a flow that runs
  // before main has been told about the repository, or with no repository at
  // all. Adding to this list widens what a compromised renderer can reach.
  it.each([
    "repositoryConfigGet",
    "repositoryStatus",
    "repositoryInfo",
    "repositoryList",
    "revisionInfo",
    "authLocalUserInfo",
    "authLoginInteractive",
    "authLoginWithToken",
    "authLogout",
    "authUserInfo",
  ])("lets %s name its own repository", (call) => {
    expect(loreRootClass(call)).toBe("renderer-targeted");
  });

  it.each(["repositoryClone", "repositoryCreate"])(
    "leaves %s to create its own target",
    (call) => {
      expect(loreRootClass(call)).toBe("target-creating");
    }
  );

  it.each([
    "storageOpen",
    "storageClose",
    "storageGet",
    "revisionGraphBranchList",
    "revisionGraphBranchResolve",
    "revisionTreeLoad",
    "revisionTreeListChildren",
    "revisionTreeNodeInfo",
    "revisionTreeResolvePath",
    "revisionTreeClose",
  ])("pins %s, or limits it to a remote store with no root", (call) => {
    expect(loreRootClass(call)).toBe("pinned-or-remote");
  });
});

describe("the command gate", () => {
  it.each([
    "__proto__",
    "constructor",
    "toString",
    "hasOwnProperty",
    "notARealLoreCommand",
    "",
  ])("refuses %s", async (call) => {
    await expect(
      policed({ loreLibCall: call as InvokeArguments["loreLibCall"] })
    ).rejects.toThrow(`unknown command "${call}"`);
  });

  // A real SDK command, deliberately not exposed: the gate is an allow-list of
  // what this app uses, not a deny-list of what is dangerous.
  it("refuses an SDK command the app does not expose", async () => {
    await expect(
      policed({
        loreLibCall: "repositoryDelete" as InvokeArguments["loreLibCall"],
      })
    ).rejects.toThrow('unknown command "repositoryDelete"');
  });

  it("refuses a loreLibCall that is not a string", async () => {
    await expect(
      policed({ loreLibCall: { toString: () => "fileStage" } as never })
    ).rejects.toThrow("unknown command");
  });
});

// Refused, never redirected: running a call aimed at another repository
// against the loaded one would apply the caller's intent to a repository it
// never named.
describe("repository-pinned calls", () => {
  it("passes a call naming the loaded repository", async () => {
    expect((await policed({ repositoryPath: loaded })).repositoryPath).toBe(
      loaded
    );
  });

  // The CLI startup root is stored raw, so a differently spelled root must
  // still be recognised — and the SDK gets main's spelling.
  it("passes the loaded repository spelled differently, as main's root", async () => {
    const sameRoot = `${loaded}${path.sep}.`;

    expect((await policed({ repositoryPath: sameRoot })).repositoryPath).toBe(
      loaded
    );
  });

  it("refuses a call naming another repository", async () => {
    await expect(policed({ repositoryPath: other })).rejects.toThrow(
      "fileStage: repository is not the one loaded"
    );
  });

  it("refuses a call naming no repository", async () => {
    await expect(policed({ repositoryPath: "" })).rejects.toThrow(
      "fileStage: repository is not the one loaded"
    );
  });

  it("refuses a repository that is not even a path", async () => {
    await expect(policed({ repositoryPath: 42 as never })).rejects.toThrow(
      "fileStage: repository is not the one loaded"
    );
  });

  it("refuses the call when main has no repository loaded", async () => {
    await expect(policed({ repositoryPath: other }, "")).rejects.toThrow(
      "fileStage: no repository is loaded"
    );
  });

  it("leaves the rest of the call untouched", async () => {
    const args = makeArgs({
      loreLibArgs: { paths: ["a.txt"] },
      metadata: { repositoryId: "r1" },
    });

    expect(
      await enforceLoreInvokePolicy(args, loaded, isRepositoryMock)
    ).toEqual(args);
  });
});

// A root reaches the gate spelled either way: macOS's own /tmp is a symlink,
// the renderer hands back whatever it was given, and main's CLI startup path is
// stored raw. isLoadedRepository canonicalizes both sides on a string miss, so
// either spelling is recognised as the same repository and the SDK still gets
// MAIN's spelling. What must never hold is a link being followed to a DIFFERENT
// repository.
describe("symlinked roots", () => {
  it("accepts a symlink to the loaded repository, dispatching main's root", async () => {
    const link = path.join(work, "LoadedLink");
    await symlink(loaded, link, "dir");

    expect((await policed({ repositoryPath: link })).repositoryPath).toBe(
      loaded
    );
  });

  // The reverse spelling, and the shape a CLI-started session has when the user
  // typed the linked path: main's root is the link, the renderer sends the real
  // one back.
  it("accepts the real path when the loaded root is a symlink, dispatching main's linked root", async () => {
    const real = path.join(work, "RealRepo");
    await mkdir(path.join(real, ".lore"), { recursive: true });
    const linkedRoot = path.join(work, "LinkedRoot");
    await symlink(real, linkedRoot, "dir");

    expect(
      (await policed({ repositoryPath: real }, linkedRoot)).repositoryPath
    ).toBe(linkedRoot);
  });

  // The containment this whole describe exists for: a link is resolved to
  // decide WHETHER the roots match, never to decide which repository runs.
  it("refuses a symlink pointing at another repository", async () => {
    const link = path.join(work, "OtherLink");
    await symlink(other, link, "dir");

    await expect(policed({ repositoryPath: link })).rejects.toThrow(
      "fileStage: repository is not the one loaded"
    );
  });

  // The same recognition in the renderer-targeted lane, where it decides
  // whether a state-persisting status flag is allowed at all.
  it("allows checkDirty through a symlink to the loaded repository", async () => {
    const link = path.join(work, "LoadedLink");
    await symlink(loaded, link, "dir");

    expect(
      (
        await policed({
          loreLibCall: "repositoryStatus" as InvokeArguments["loreLibCall"],
          repositoryPath: link,
          loreLibArgs: { checkDirty: true },
        })
      ).repositoryPath
    ).toBe(link);
  });
});

// Two string-level traps in a root compare, in opposite directions: a sibling
// that merely starts with the loaded root's name is a DIFFERENT repository (a
// "repo-copy" backup beside the repo), while the loaded root wearing a trailing
// separator is the SAME one.
describe("look-alike roots", () => {
  it("refuses a sibling whose name starts with the loaded root's name", async () => {
    const lookAlike = `${loaded}-copy`;
    await mkdir(path.join(lookAlike, ".lore"), { recursive: true });

    await expect(policed({ repositoryPath: lookAlike })).rejects.toThrow(
      "fileStage: repository is not the one loaded"
    );
  });

  it("accepts the loaded root with a trailing separator, as main's root", async () => {
    expect(
      (await policed({ repositoryPath: `${loaded}${path.sep}` })).repositoryPath
    ).toBe(loaded);
  });
});

describe("renderer-targeted calls", () => {
  const status = (
    repositoryPath: unknown,
    loadedRoot = loaded
  ): Promise<InvokeArguments> =>
    policed(
      {
        loreLibCall: "repositoryStatus" as InvokeArguments["loreLibCall"],
        repositoryPath: repositoryPath as string,
      },
      loadedRoot
    );

  // loreLoadRepository reads the repository it is opening before main has been
  // told about it, so this is the case that cannot be pinned.
  it("keeps a repository main has not loaded", async () => {
    expect((await status(other)).repositoryPath).toBe(other);
  });

  it("keeps an empty repository as no repository, whatever is loaded", async () => {
    expect((await status("")).repositoryPath).toBe("");
    expect((await status(undefined)).repositoryPath).toBe("");
  });

  it("is allowed with no repository loaded", async () => {
    expect((await status(other, "")).repositoryPath).toBe(other);
  });

  // Thunks: the cases are built at collection time, before beforeEach has made
  // the directories.
  it.each<[string, () => string]>([
    ["a directory carrying no repository marker", () => plain],
    ["a path that does not exist", () => path.join(work, "gone")],
  ])("refuses %s", async (_label, candidate) => {
    await expect(status(candidate())).rejects.toThrow(
      "repositoryStatus: not a repository"
    );
  });

  it.each([
    ["a relative path", "Loaded"],
    ["a traversal segment", "/repos/../Loaded"],
    ["a NUL byte", "/repos/Loaded\0/etc"],
    ["a non-string", 42],
  ])("refuses %s", async (_label, candidate) => {
    await expect(status(candidate)).rejects.toThrow(
      "repositoryStatus: invalid repository path"
    );
  });
});

// A virtualized repository's metadata lives in Lore's global directory, not
// beneath the workspace, so the on-disk marker alone would refuse it; the SDK
// check is the fallback, same pattern isLoreRepository.ts uses for delete.
describe("renderer-targeted calls against a virtualized repository", () => {
  const status = (
    repositoryPath: unknown,
    loadedRoot = loaded
  ): Promise<InvokeArguments> =>
    policed(
      {
        loreLibCall: "repositoryStatus" as InvokeArguments["loreLibCall"],
        repositoryPath: repositoryPath as string,
      },
      loadedRoot
    );

  it("keeps a markerless path the SDK recognizes as a repository", async () => {
    isRepositoryMock.mockResolvedValue(true);

    const result = await status(plain, "");

    expect(result.repositoryPath).toBe(plain);
    expect(isRepositoryMock).toHaveBeenCalledWith(plain);
  });

  it("refuses a markerless path the SDK also rejects", async () => {
    isRepositoryMock.mockResolvedValue(false);

    await expect(status(plain, "")).rejects.toThrow(
      "repositoryStatus: not a repository"
    );
  });

  // Distinct message from the confirmed-refusal case, so the renderer can
  // offer a retry.
  it("reports a markerless path as inconclusive when the SDK check rejects", async () => {
    isRepositoryMock.mockRejectedValue(new Error("no lore service"));

    await expect(status(plain, "")).rejects.toThrow(
      "repositoryStatus: repository check timed out or failed"
    );
  });

  it("refuses authLoginInteractive on a plain folder as not a repository", async () => {
    isRepositoryMock.mockResolvedValue(false);

    await expect(
      policed(
        {
          loreLibCall: "authLoginInteractive" as InvokeArguments["loreLibCall"],
          repositoryPath: plain,
        },
        ""
      )
    ).rejects.toThrow("authLoginInteractive: not a repository");
  });

  // The fast path never pays for a round trip: a marked repository is trusted
  // on the on-disk check alone.
  it("does not ask the SDK when the on-disk marker is already present", async () => {
    await status(other, "");

    expect(isRepositoryMock).not.toHaveBeenCalled();
  });

  it("reuses a verified root without asking the SDK again", async () => {
    isRepositoryMock.mockResolvedValue(true);

    await status(plain, "");
    await status(plain, "");

    expect(isRepositoryMock).toHaveBeenCalledTimes(1);
  });

  it("asks the SDK again once the verified-root cache entry expires", async () => {
    vi.useFakeTimers();
    try {
      isRepositoryMock.mockResolvedValue(true);

      await status(plain, "");
      vi.advanceTimersByTime(5 * 60_000 + 1);
      await status(plain, "");

      expect(isRepositoryMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  // Deletion must not let a folder recreated at the same path ride on the
  // deleted folder's cached "yes".
  it("asks the SDK again for a path evicted after deletion", async () => {
    isRepositoryMock.mockResolvedValue(true);

    await status(plain, "");
    evictVerifiedRoot(plain);
    await status(plain, "");

    expect(isRepositoryMock).toHaveBeenCalledTimes(2);
  });
});

describe("target-creating calls", () => {
  it.each(["repositoryClone", "repositoryCreate"])(
    "leaves %s pointing at the caller's target",
    async (call) => {
      const target = path.join(work, "brand-new");

      const args = await policed({
        loreLibCall: call as InvokeArguments["loreLibCall"],
        repositoryPath: target,
      });

      expect(args.repositoryPath).toBe(target);
    }
  );

  // The leaf is a name the server chose; lorelib creates whatever it is given.
  it.each([
    ["a traversal segment", "../../.target"],
    ["a trailing separator", "repo/"],
    ["a trailing backslash", "repo\\"],
    ["a backslash in the leaf", "..\\..\\outside"],
    ["a dot leaf", "."],
    ["a control character", "re\u0007po"],
  ])("refuses a target with %s", async (_label, leaf) => {
    for (const call of ["repositoryClone", "repositoryCreate"]) {
      await expect(
        policed({
          loreLibCall: call as InvokeArguments["loreLibCall"],
          repositoryPath: `${work}/${leaf}`,
        })
      ).rejects.toThrow(`${call}: invalid target path`);
    }
  });

  it.each([
    ["a relative target", "brand-new"],
    ["an empty target", ""],
    ["a filesystem root", path.parse(process.cwd()).root],
    ["a non-string", 42],
  ])("refuses %s", async (_label, target) => {
    await expect(
      policed({
        loreLibCall: "repositoryClone" as InvokeArguments["loreLibCall"],
        repositoryPath: target as string,
      })
    ).rejects.toThrow("repositoryClone: invalid target path");
  });

  it("allows a clone with no repository loaded", async () => {
    const target = path.join(work, "brand-new");

    expect(
      (
        await policed(
          {
            loreLibCall: "repositoryClone" as InvokeArguments["loreLibCall"],
            repositoryPath: target,
          },
          ""
        )
      ).repositoryPath
    ).toBe(target);
  });
});

// repositoryInstanceMove is repository-pinned, not target-creating, so its
// targetPath gets its own safety check (assertSafeRelocationTarget) instead.
describe("repositoryInstanceMove's relocation target", () => {
  const move = (targetPath: unknown): Promise<InvokeArguments> =>
    policed({
      loreLibCall: "repositoryInstanceMove" as InvokeArguments["loreLibCall"],
      loreLibArgs: { targetPath },
    });

  it("leaves a safe absolute target untouched", async () => {
    const target = path.join(work, "brand-new");

    expect((await move(target)).loreLibArgs).toEqual({ targetPath: target });
  });

  it("refuses a call naming another repository, even with a safe target", async () => {
    await expect(
      policed({
        loreLibCall: "repositoryInstanceMove" as InvokeArguments["loreLibCall"],
        repositoryPath: other,
        loreLibArgs: { targetPath: path.join(work, "brand-new") },
      })
    ).rejects.toThrow(
      "repositoryInstanceMove: repository is not the one loaded"
    );
  });

  it.each([
    ["a traversal segment", "../../.target"],
    ["a trailing separator", "repo/"],
    ["a trailing backslash", "repo\\"],
    ["a backslash in the leaf", "..\\..\\outside"],
    ["a dot leaf", "."],
    ["a control character", "re\u0007po"],
  ])("refuses a target with %s", async (_label, leaf) => {
    await expect(move(`${work}/${leaf}`)).rejects.toThrow(
      "repositoryInstanceMove: invalid target path"
    );
  });

  it.each([
    ["a relative target", "brand-new"],
    ["an empty target", ""],
    ["a missing target", undefined],
    ["a non-string", 42],
  ])("refuses %s", async (_label, target) => {
    await expect(move(target)).rejects.toThrow(
      "repositoryInstanceMove: invalid target path"
    );
  });

  // A safe absolute leaf is not enough on its own: a target inside the
  // repository being moved would have Lore move the folder into itself.
  it("refuses a target inside the repository being moved", async () => {
    await expect(move(path.join(loaded, "sub", "new"))).rejects.toThrow(
      "repositoryInstanceMove: invalid target path"
    );
  });

  it("refuses the loaded repository root itself as a target", async () => {
    await expect(move(loaded)).rejects.toThrow(
      "repositoryInstanceMove: invalid target path"
    );
  });

  it("refuses a target that already exists", async () => {
    await expect(move(other)).rejects.toThrow(
      "repositoryInstanceMove: target already exists"
    );
  });

  it("does not touch targetPath on any other command", async () => {
    expect(
      (await policed({ loreLibArgs: { targetPath: "not even checked" } }))
        .loreLibArgs
    ).toEqual({ targetPath: "not even checked" });
  });
});

// workingDirectory is where lorelib resolves a call's relative paths, and with
// no repositoryPath it is also where it goes looking for a repository — so a
// forwarded one is repositoryPath under another name.
describe("pinned-or-remote calls", () => {
  const remoteStore = {
    inMemory: true,
    hasRemoteConfig: true,
    remoteConfig: { remoteUrl: "lores://server.example/team/game" },
  };
  const remoteOpen = (loreLibArgs: Record<string, unknown> = remoteStore) => ({
    loreLibCall: "storageOpen" as InvokeArguments["loreLibCall"],
    repositoryPath: "",
    loreLibArgs,
  });

  it("opens an in-memory remote store with no root, whatever is loaded", async () => {
    expect((await policed(remoteOpen())).repositoryPath).toBe("");
    expect((await policed(remoteOpen(), "")).repositoryPath).toBe("");
  });

  it.each(["lores://localhost", "urc://server.example:9000/team/game"])(
    "accepts the Lore remote %s, repository path included",
    async (remoteUrl) => {
      const loreLibArgs = { ...remoteStore, remoteConfig: { remoteUrl } };
      expect((await policed(remoteOpen(loreLibArgs))).loreLibArgs).toEqual(
        loreLibArgs
      );
    }
  );

  it.each<[string, Record<string, unknown>]>([
    ["is not in-memory", { ...remoteStore, inMemory: false }],
    ["names a local repository", { ...remoteStore, repositoryPath: "/x" }],
    ["has no remote binding", { ...remoteStore, hasRemoteConfig: false }],
    ["has an empty remote URL", { ...remoteStore, remoteConfig: {} }],
    ["passes a non-boolean flag", { ...remoteStore, inMemory: "true" }],
    [
      "names a non-Lore scheme",
      { ...remoteStore, remoteConfig: { remoteUrl: "https://server/team" } },
    ],
    [
      "names a file URL",
      { ...remoteStore, remoteConfig: { remoteUrl: "file:///etc/passwd" } },
    ],
    [
      "names a URL with no host",
      { ...remoteStore, remoteConfig: { remoteUrl: "lores:server" } },
    ],
    [
      "names something that is not a URL",
      { ...remoteStore, remoteConfig: { remoteUrl: "not a url" } },
    ],
  ])("refuses a no-root storageOpen that %s", async (_label, loreLibArgs) => {
    await expect(policed(remoteOpen(loreLibArgs))).rejects.toThrow(
      /may only open an in-memory store bound to a remote/
    );
  });

  it.each([
    "storageGet",
    "storageClose",
    "revisionTreeLoad",
    "revisionTreeNodeInfo",
    "revisionTreeResolvePath",
    "revisionTreeClose",
  ])("lets %s act on a handle with no root", async (call) => {
    const loreLibArgs = { handle: { handleId: 7 }, path: "views/team.json" };
    const result = await policed(
      {
        loreLibCall: call as InvokeArguments["loreLibCall"],
        repositoryPath: "",
        loreLibArgs,
      },
      ""
    );
    expect(result.repositoryPath).toBe("");
    expect(result.loreLibArgs).toEqual(loreLibArgs);
  });

  it("opens the loaded repository's store, as main's root", async () => {
    const result = await policed({
      loreLibCall: "storageOpen" as InvokeArguments["loreLibCall"],
      repositoryPath: loaded,
      loreLibArgs: { repositoryPath: `${loaded}${path.sep}` },
    });
    expect(result.repositoryPath).toBe(loaded);
    expect(result.loreLibArgs).toEqual({ repositoryPath: loaded });
  });

  it("refuses opening another repository's store from the loaded root", async () => {
    await expect(
      policed({
        loreLibCall: "storageOpen" as InvokeArguments["loreLibCall"],
        repositoryPath: loaded,
        loreLibArgs: { repositoryPath: other },
      })
    ).rejects.toThrow(/may only open the loaded repository/);
  });

  it("refuses an in-memory store under a non-empty root", async () => {
    await expect(
      policed({ ...remoteOpen(), repositoryPath: loaded })
    ).rejects.toThrow(/may only open the loaded repository/);
  });

  it("[mine-scope] lists branches through a remote store from the loaded root", async () => {
    expect((await policed(remoteOpen(), loaded)).repositoryPath).toBe("");
    const result = await policed({
      loreLibCall: "revisionGraphBranchList" as InvokeArguments["loreLibCall"],
      repositoryPath: loaded,
      loreGlobalArgs: { remote: true },
      loreLibArgs: {
        store: { handleId: 3 },
        repository: "repo-id",
        creator: "user-id",
      },
    });
    expect(result.repositoryPath).toBe(loaded);
    expect(result.loreGlobalArgs).toEqual({ remote: true });
  });

  it("refuses a handle call naming another repository", async () => {
    await expect(
      policed({
        loreLibCall:
          "revisionTreeListChildren" as InvokeArguments["loreLibCall"],
        repositoryPath: other,
        loreLibArgs: { handle: { handleId: 3 } },
      })
    ).rejects.toThrow(/repository is not the one loaded/);
  });

  it("refuses a handle call naming a repository when none is loaded", async () => {
    await expect(
      policed(
        {
          loreLibCall:
            "revisionTreeListChildren" as InvokeArguments["loreLibCall"],
          repositoryPath: loaded,
          loreLibArgs: { handle: { handleId: 3 } },
        },
        ""
      )
    ).rejects.toThrow(/no repository is loaded/);
  });

  it("drops skipVerify from a remote and a pinned storageOpen, and logs it", async () => {
    const remote = await policed(
      remoteOpen({ ...remoteStore, skipVerify: true })
    );
    const pinned = await policed({
      loreLibCall: "storageOpen" as InvokeArguments["loreLibCall"],
      repositoryPath: loaded,
      loreLibArgs: { repositoryPath: loaded, skipVerify: false },
    });
    expect(remote.loreLibArgs).toEqual(remoteStore);
    expect(pinned.loreLibArgs).toEqual({ repositoryPath: loaded });
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining("skipVerify")
    );
  });

  it("leaves a storageOpen without skipVerify by reference", async () => {
    const result = await policed(remoteOpen());
    expect(result.loreLibArgs).toBe(remoteStore);
  });
});

describe("global args", () => {
  it("drops workingDirectory and keeps the rest", async () => {
    const args = await policed({
      loreGlobalArgs: {
        workingDirectory: other,
        force: true,
        offline: true,
      } as InvokeArguments["loreGlobalArgs"],
    });

    expect(args.loreGlobalArgs).toEqual({ force: true, offline: true });
  });

  it("drops it from a renderer-targeted call as well", async () => {
    const args = await policed({
      loreLibCall: "repositoryList" as InvokeArguments["loreLibCall"],
      repositoryPath: "",
      loreGlobalArgs: {
        workingDirectory: other,
      } as InvokeArguments["loreGlobalArgs"],
    });

    expect(args.loreGlobalArgs).toEqual({});
  });

  it("drops it from a clone too", async () => {
    const args = await policed({
      loreLibCall: "repositoryClone" as InvokeArguments["loreLibCall"],
      repositoryPath: path.join(work, "brand-new"),
      loreGlobalArgs: {
        workingDirectory: other,
      } as InvokeArguments["loreGlobalArgs"],
    });

    expect(args.loreGlobalArgs).toEqual({});
  });

  it("leaves args with no global args alone", async () => {
    expect((await policed({})).loreGlobalArgs).toBeUndefined();
  });
});

// Beyond workingDirectory: two more globals the renderer may not choose.
// `trustRemote` makes every payload fetched from the remote skip hashing, and
// `identityToken`/`accessToken` run the call with a credential the caller
// supplied instead of the one in the secure token store. Nothing in the app or
// in packages/ sets any of them.
describe("untrusted global args", () => {
  const globals = async (
    loreGlobalArgs: Record<string, unknown>,
    overrides: Partial<InvokeArguments> = {}
  ): Promise<unknown> =>
    (
      await policed({
        loreGlobalArgs: loreGlobalArgs as InvokeArguments["loreGlobalArgs"],
        ...overrides,
      })
    ).loreGlobalArgs;

  // The lane a call lands on is decided after the policy, so each field has to
  // be gone for the in-process path (fileStage, a pinned write), the
  // worker-routed reads (repositoryList, repositoryStatus) and the clone.
  const lanes: [string, Partial<InvokeArguments>][] = [
    ["an in-process pinned write", {}],
    [
      "a worker-routed renderer-targeted read",
      {
        loreLibCall: "repositoryList" as InvokeArguments["loreLibCall"],
        repositoryPath: "",
      },
    ],
    [
      "a worker-routed status read",
      {
        loreLibCall: "repositoryStatus" as InvokeArguments["loreLibCall"],
        repositoryPath: "",
      },
    ],
  ];

  describe.each(lanes)("on %s", (_label, overrides) => {
    it.each(["trustRemote", "identityToken", "accessToken", "correlationId"])(
      "drops %s",
      async (key) => {
        const value = key === "trustRemote" ? true : "secret";

        expect(await globals({ [key]: value }, overrides)).toEqual({});
      }
    );

    it("drops all of them at once, keeping the unrelated globals", async () => {
      expect(
        await globals(
          {
            workingDirectory: other,
            trustRemote: true,
            identityToken: "id-token",
            accessToken: "access-token",
            identity: "u-me",
            force: true,
            offline: true,
            local: true,
            dryRun: true,
            maxConnections: 4,
            cache: true,
            stats: 1,
            eventIntervalMs: 250,
            storeKeepAlive: true,
          },
          overrides
        )
      ).toEqual({
        identity: "u-me",
        force: true,
        offline: true,
        local: true,
        dryRun: true,
        maxConnections: 4,
        cache: true,
        stats: 1,
        eventIntervalMs: 250,
        storeKeepAlive: true,
      });
    });

    it.each(["repositoryInstanceDelete", "repositoryInstanceMove"])(
      "drops dryRun from %s, keeping the other globals",
      async (loreLibCall) => {
        expect(
          await globals(
            { dryRun: true, offline: true },
            {
              loreLibCall: loreLibCall as InvokeArguments["loreLibCall"],
              loreLibArgs:
                loreLibCall === "repositoryInstanceMove"
                  ? { targetPath: path.join(work, "brand-new") }
                  : {},
            }
          )
        ).toEqual({ offline: true });
      }
    );
  });

  // A clone takes the caller's target verbatim, so its globals are the one
  // place the strip could have been skipped.
  it("drops them from a clone, leaving its own loreLibArgs alone", async () => {
    const args = await policed({
      loreLibCall: "repositoryClone" as InvokeArguments["loreLibCall"],
      repositoryPath: path.join(work, "brand-new"),
      loreGlobalArgs: {
        trustRemote: true,
        identityToken: "id-token",
        accessToken: "access-token",
        offline: true,
      } as InvokeArguments["loreGlobalArgs"],
      loreLibArgs: {
        repositoryUrl: "lores://host/repo",
        sharedStorePath: "/Volumes/Store",
        useSharedStore: 1,
      },
    });

    expect(args.loreGlobalArgs).toEqual({ offline: true });
    expect(args.loreLibArgs).toEqual({
      repositoryUrl: "lores://host/repo",
      sharedStorePath: "/Volumes/Store",
      useSharedStore: 1,
    });
  });

  // A falsy value still has to go: the SDK trusts the remote on "any non-zero
  // value", and leaving the key in place would let the meaning of a
  // zero-initialized struct drift.
  it("drops a field that was set to a falsy value", async () => {
    expect(await globals({ trustRemote: false, identityToken: "" })).toEqual(
      {}
    );
  });

  it.each([
    "trustRemote",
    "identityToken",
    "accessToken",
    "workingDirectory",
    "correlationId",
  ])("logs the drop of %s, since nothing in the app sets one", async (key) => {
    await globals({ [key]: "x" });

    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining(`supplied ${key}`)
    );
  });

  it("names every dropped field in one log line", async () => {
    await globals({ trustRemote: true, accessToken: "a", force: true });

    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining("supplied trustRemote, accessToken")
    );
  });

  it("leaves untouched globals by reference, and logs nothing", async () => {
    const loreGlobalArgs = {
      identity: "u-me",
      force: true,
    } as InvokeArguments["loreGlobalArgs"];

    expect(
      (
        await enforceLoreInvokePolicy(
          makeArgs({ loreGlobalArgs }),
          loaded,
          isRepositoryMock
        )
      ).loreGlobalArgs
    ).toBe(loreGlobalArgs);
    expect(log.warn).not.toHaveBeenCalled();
  });
});

// The SDK returns the DECRYPTED cached token when asked, in events that are
// forwarded to the renderer that made the call — and plugins share that
// renderer's window.api. So a flag whose only effect is to put a credential in
// the stream is dropped, and the one flag the app genuinely needs keeps
// working.
describe("credential-returning flags", () => {
  const auth = async (
    loreLibCall: string,
    loreLibArgs: Record<string, unknown>
  ): Promise<unknown> =>
    (
      await policed({
        loreLibCall: loreLibCall as InvokeArguments["loreLibCall"],
        loreLibArgs,
      })
    ).loreLibArgs;

  it("drops authLocalUserInfo's withAccessToken, keeping the rest", async () => {
    expect(
      await auth("authLocalUserInfo", {
        withAccessToken: true,
        authEndpoint: "https://auth.example.com",
      })
    ).toEqual({ authEndpoint: "https://auth.example.com" });
  });

  // Not a token flag by accident: loreLoadRepository, the clone flow and the
  // create flow all read preferredUsername / expires off the AUTH_USER_TOKEN
  // event this emits, and the SDK emits nothing without it.
  it("keeps authLocalUserInfo's withIdentityToken", async () => {
    expect(
      await auth("authLocalUserInfo", {
        withIdentityToken: true,
        withAccessToken: true,
      })
    ).toEqual({ withIdentityToken: true });
  });

  it("drops a flag set to any truthy or falsy value", async () => {
    expect(await auth("authLocalUserInfo", { withAccessToken: false })).toEqual(
      {}
    );
    expect(await auth("authLocalUserInfo", { withAccessToken: 1 })).toEqual({});
  });

  it("logs the drop, since no call site in the app asks for one", async () => {
    await auth("authLocalUserInfo", { withAccessToken: true });

    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining("asked for withAccessToken")
    );
  });

  it("leaves args without a token flag by reference", async () => {
    const loreLibArgs = { paths: ["a.txt"] };

    expect(
      (
        await enforceLoreInvokePolicy(
          makeArgs({ loreLibArgs }),
          loaded,
          isRepositoryMock
        )
      ).loreLibArgs
    ).toBe(loreLibArgs);
  });

  it("leaves a non-object loreLibArgs alone", async () => {
    expect(await auth("authLocalUserInfo", undefined as never)).toBeUndefined();
  });
});

// repositoryStatus has to stay renderer-targeted (the load flow reads it
// before main knows the repository), but checkDirty and reset persist what
// they find in the staged state — a write to whichever repository the caller
// named. Refused for any root but the loaded one. scan persists too, but the
// delete dialog must scan a repository that is not loaded, so it is allowed
// against any marked repository.
describe("repositoryStatus state-persisting flags", () => {
  const status = (
    loreLibArgs: Record<string, unknown>,
    repositoryPath: string = other
  ): Promise<InvokeArguments> =>
    policed({
      loreLibCall: "repositoryStatus" as InvokeArguments["loreLibCall"],
      repositoryPath,
      loreLibArgs,
    });

  it.each(["checkDirty", "reset"])(
    "refuses %s against a repository main has not loaded",
    async (flag) => {
      await expect(status({ staged: true, [flag]: true })).rejects.toThrow(
        `repositoryStatus: state-persisting flags (${flag})`
      );
    }
  );

  it("names every offending flag in one refusal", async () => {
    await expect(
      status({ scan: true, checkDirty: true, reset: true })
    ).rejects.toThrow("state-persisting flags (checkDirty, reset)");
  });

  // What the delete dialog sends to warn about uncommitted work.
  it("allows a scan of a repository main has not loaded", async () => {
    expect((await status({ staged: true, scan: true })).repositoryPath).toBe(
      other
    );
  });

  it("allows a scan with no repository loaded", async () => {
    expect(
      (
        await enforceLoreInvokePolicy(
          makeArgs({
            loreLibCall: "repositoryStatus" as InvokeArguments["loreLibCall"],
            repositoryPath: other,
            loreLibArgs: { staged: true, scan: true },
          }),
          "",
          isRepositoryMock
        )
      ).repositoryPath
    ).toBe(other);
  });

  // What loreLoadRepository sends when opening or importing a repository main
  // has not loaded. Refusing this would break opening a repository.
  it("allows the read-only open flags", async () => {
    expect((await status({ staged: true, scan: false })).repositoryPath).toBe(
      other
    );
  });

  it.each([
    ["the repositories-list count", { count: true }],
    ["a revision-only read", { revisionOnly: true, syncPoint: true }],
    ["a scoped read", { staged: true, paths: ["a.txt"] }],
  ])("allows %s", async (_label, loreLibArgs) => {
    expect((await status(loreLibArgs)).repositoryPath).toBe(other);
  });

  it.each(["scan", "checkDirty", "reset"])(
    "allows %s against the loaded repository",
    async (flag) => {
      expect((await status({ [flag]: true }, loaded)).repositoryPath).toBe(
        loaded
      );
    }
  );

  it("allows checkDirty when the loaded root is spelled differently", async () => {
    const sameRoot = `${loaded}${path.sep}.`;

    expect((await status({ checkDirty: true }, sameRoot)).repositoryPath).toBe(
      sameRoot
    );
  });

  // "" is "no repository": lorelib would look for one from the process cwd,
  // so a scan has nothing legitimate to walk.
  it("refuses a scan with no repository named", async () => {
    await expect(status({ scan: true }, "")).rejects.toThrow(
      "repositoryStatus: a scan needs a repository"
    );
  });

  it.each(["checkDirty", "reset"])(
    "refuses %s with no repository named",
    async (flag) => {
      await expect(status({ [flag]: true }, "")).rejects.toThrow(
        "state-persisting flags"
      );
    }
  );

  // The flag name is only special on repositoryStatus: fileStage's own `scan`
  // asks for a recursive filesystem walk of the paths it was given, and the
  // call is pinned to the loaded repository anyway.
  it("leaves a pinned command's own scan flag alone", async () => {
    const args = await policed({
      loreLibArgs: { paths: ["a.txt"], scan: true },
    });

    expect(args.loreLibArgs).toEqual({ paths: ["a.txt"], scan: true });
  });
});
