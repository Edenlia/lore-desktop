// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import {
  mkdirSync,
  mkdtempSync,
  realpath,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { lstat, readdir } from "fs/promises";
import { tmpdir } from "os";
import { basename, join } from "path";

import { DEFAULT_LISTING_PAGE_SIZE, MAX_LISTING_PAGE_SIZE } from "@shared/fs";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { readDirPage, readDirTree } from "./readDirTree";
import { clearRealpathRootCache } from "../utils/resolveInsideDirectory";

import type { FsNode } from "@shared/fs";
import type * as FsModuleNs from "fs";
import type * as FsPromisesModuleNs from "fs/promises";

type Dirent = FsModuleNs.Dirent;
type FsModule = typeof FsModuleNs;
type FsPromisesModule = typeof FsPromisesModuleNs;

// Wrapped (not replaced) so the tree is still read from disk, while a test
// can count lstat calls or hand back a directory listing a real disk won't.
vi.mock("fs/promises", async (importOriginal) => {
  const actual = await importOriginal<FsPromisesModule>();
  return {
    ...actual,
    lstat: vi.fn(actual.lstat),
    readdir: vi.fn(actual.readdir),
  };
});

const MARKER_NAMES = [".lore", ".urc"];

// Entry lstats, leaving out the nested-repository marker checks every
// directory makes.
function entryLstatPaths(): string[] {
  return vi
    .mocked(lstat)
    .mock.calls.map(([target]) => String(target))
    .filter((target) => !MARKER_NAMES.includes(basename(target)));
}

type DirentKind = "file" | "directory" | "symlink" | "unknown";

function fakeDirent(name: string, kind: DirentKind): Dirent {
  return {
    name,
    isFile: () => kind === "file",
    isDirectory: () => kind === "directory",
    isSymbolicLink: () => kind === "symlink",
    isBlockDevice: () => false,
    isCharacterDevice: () => false,
    isFIFO: () => false,
    isSocket: () => false,
  } as unknown as Dirent;
}

// realpath.native is wrapped (not replaced) so a test can simulate a VFS
// mount (SWFS, FUSE) that rejects the native call while readdir,
// lstat and the portable realpath keep working.
vi.mock("fs", async (importOriginal) => {
  const actual = await importOriginal<FsModule>();
  const realpathMock = vi.fn(actual.realpath) as typeof actual.realpath & {
    native: typeof actual.realpath.native;
  };
  realpathMock.native = vi.fn(actual.realpath.native);
  return { ...actual, realpath: realpathMock };
});

let dir: string;
let outsideDir: string;
let plainOnlyDir: string;
let swapDir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "rdt-"));

  // A plain subfolder with one file, for baseline recursion coverage.
  mkdirSync(join(dir, "plain"));
  writeFileSync(join(dir, "plain", "a.txt"), "a");

  // A nested repository: its own .lore directory bounds it.
  mkdirSync(join(dir, "nested"));
  mkdirSync(join(dir, "nested", ".lore"));
  writeFileSync(join(dir, "nested", "secret.txt"), "should not be read");

  // Legacy marker name, same treatment.
  mkdirSync(join(dir, "nested-legacy"));
  mkdirSync(join(dir, "nested-legacy", ".urc"));

  // A top-level file, to check sort order against the nested-repo folders.
  writeFileSync(join(dir, "z-file.txt"), "z");

  // The repo's own metadata folder: must never appear as a row.
  mkdirSync(join(dir, ".lore"));
  writeFileSync(join(dir, ".lore", "view"), "/Engine");

  // Git metadata at the root and below an ordinary folder.
  mkdirSync(join(dir, ".git"));
  writeFileSync(join(dir, ".git", "HEAD"), "ref: refs/heads/main");
  mkdirSync(join(dir, "with-git"));
  mkdirSync(join(dir, "with-git", ".git"));
  writeFileSync(join(dir, "with-git", "b.txt"), "b");

  // A directory symlink into the repo's own metadata.
  symlinkSync(join(dir, ".lore"), join(dir, "meta-link"), "dir");

  // A directory symlink into the nested repository: the boundary has to
  // hold on this path too, not just for a physical directory entry.
  symlinkSync(join(dir, "nested"), join(dir, "nested-link"), "dir");

  // In-repo links to a folder and a file, a dangling link, and a link out of
  // the repository.
  symlinkSync(join(dir, "plain"), join(dir, "plain-link"), "dir");
  symlinkSync(join(dir, "z-file.txt"), join(dir, "file-link"), "file");
  symlinkSync(join(dir, "missing-target"), join(dir, "dangling-link"), "file");
  outsideDir = mkdtempSync(join(tmpdir(), "rdt-outside-"));
  writeFileSync(join(outsideDir, "host.txt"), "host");
  symlinkSync(outsideDir, join(dir, "escape-link"), "dir");

  // Its lstat is made to fail where a test needs a per-entry error node; a
  // symlink is the kind of entry that still gets one.
  symlinkSync(join(dir, "z-file.txt"), join(dir, "broken-link"), "file");

  // Entries a listing reports as folders but that are symlinks on disk, as
  // after a swap between readdir and recursion.
  swapDir = mkdtempSync(join(tmpdir(), "rdt-swap-"));
  mkdirSync(join(swapDir, "inside"));
  writeFileSync(join(swapDir, "inside", "i.txt"), "i");
  symlinkSync(outsideDir, join(swapDir, "swapped-out"), "dir");
  symlinkSync(join(swapDir, "inside"), join(swapDir, "swapped-in"), "dir");
  mkdirSync(join(swapDir, "real"));
  writeFileSync(join(swapDir, "real", "r.txt"), "r");
  writeFileSync(join(swapDir, "now-file"), "f");

  // Only plain files and folders, for counting lstat calls.
  plainOnlyDir = mkdtempSync(join(tmpdir(), "rdt-plain-"));
  mkdirSync(join(plainOnlyDir, "src"));
  mkdirSync(join(plainOnlyDir, "src", "deep"));
  writeFileSync(join(plainOnlyDir, "src", "deep", "c.txt"), "c");
  writeFileSync(join(plainOnlyDir, "src", "b.txt"), "b");
  writeFileSync(join(plainOnlyDir, "a.txt"), "a");
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(outsideDir, { recursive: true, force: true });
  rmSync(plainOnlyDir, { recursive: true, force: true });
  rmSync(swapDir, { recursive: true, force: true });
});

afterEach(() => {
  vi.mocked(lstat).mockReset();
  vi.mocked(readdir).mockReset();
});

describe("readDirTree", () => {
  it("recurses into an ordinary directory as before", async () => {
    const nodes = await readDirTree(dir, 2, dir);
    const plain = nodes.find((n) => n.name === "plain");

    expect(plain?.type).toBe("directory");
    expect(plain?.isNestedRepository).toBeUndefined();
    expect(plain?.children?.map((c) => c.name)).toEqual(["a.txt"]);
  });

  it("marks a directory containing .lore as a nested repository and does not recurse into it", async () => {
    const nodes = await readDirTree(dir, 2, dir);
    const nested = nodes.find((n) => n.name === "nested");

    expect(nested?.type).toBe("directory");
    expect(nested?.isNestedRepository).toBe(true);
    expect(nested?.children).toBeUndefined();
  });

  it("recognizes the legacy .urc marker the same way", async () => {
    const nodes = await readDirTree(dir, 2, dir);
    const nested = nodes.find((n) => n.name === "nested-legacy");

    expect(nested?.isNestedRepository).toBe(true);
    expect(nested?.children).toBeUndefined();
  });

  it("still detects a nested repository at depth 0, where nothing recurses anyway", async () => {
    const nodes = await readDirTree(dir, 0, dir);
    const nested = nodes.find((n) => n.name === "nested");

    // The marker isn't just "recursion didn't happen" - it's set
    // independently of maxDepth, since the clone dialog's listing (depth 0)
    // needs it as much as a fully expanded tree does.
    expect(nested?.isNestedRepository).toBe(true);
  });

  it("marks a directory symlink into a nested repository as nested and does not recurse into it", async () => {
    const nodes = await readDirTree(dir, 2, dir);
    const link = nodes.find((n) => n.name === "nested-link");

    expect(link?.type).toBe("symlink");
    expect(link?.symlinkTargetType).toBe("directory");
    expect(link?.isNestedRepository).toBe(true);
    expect(link?.children).toBeUndefined();
  });

  it("sorts nested-repository folders with other folders, not with files", async () => {
    const nodes = await readDirTree(dir, 1, dir);
    const names = nodes.map((n) => n.name);

    const lastFolderIndex = Math.max(
      names.indexOf("plain"),
      names.indexOf("nested"),
      names.indexOf("nested-legacy")
    );
    const fileIndex = names.indexOf("z-file.txt");

    expect(lastFolderIndex).toBeLessThan(fileIndex);
  });

  it("never lists the repo's own .lore metadata folder at the root", async () => {
    const nodes = await readDirTree(dir, 2, dir);

    expect(nodes.find((n) => n.name === ".lore")).toBeUndefined();
  });

  it("does not recurse into .lore to find it either", async () => {
    const nodes = await readDirTree(dir, 2, dir);
    const names = nodes.flatMap((n) => [n.name, ...(n.children ?? [])]);

    expect(names).not.toContain(".lore");
  });

  it("never lists .git at the root or below an ordinary folder", async () => {
    const nodes = await readDirTree(dir, 2, dir);
    const withGit = nodes.find((n) => n.name === "with-git");

    expect(nodes.find((n) => n.name === ".git")).toBeUndefined();
    expect(withGit?.children?.map((c) => c.name)).toEqual(["b.txt"]);
  });

  it("never lists metadata when the listing starts below the root", async () => {
    const nested = await readDirTree(join(dir, "nested"), 2, dir);
    const withGit = await readDirTree(join(dir, "with-git"), 2, dir);

    expect(nested.map((n) => n.name)).toEqual(["secret.txt"]);
    expect(withGit.map((n) => n.name)).toEqual(["b.txt"]);
  });

  it("does not expose or recurse into a symlink to metadata", async () => {
    const nodes = await readDirTree(dir, 2, dir);
    const link = nodes.find((n) => n.name === "meta-link");

    expect(link?.symlinkTargetType).toBe("other");
    expect(link?.symlinkTarget).toBeUndefined();
    expect(link?.children).toBeUndefined();
  });

  describe("when the native realpath rejects, as on an SWFS mount", () => {
    // Earlier tests warm the root cache through the real native call; a stale
    // entry would be compared against the portable realpath's target, and on
    // Windows those can differ (8.3 short path vs. long path).
    beforeEach(() => {
      clearRealpathRootCache();
    });

    afterEach(() => {
      vi.mocked(realpath.native).mockReset();
      vi.mocked(realpath).mockReset();
      clearRealpathRootCache();
    });

    it("still lists the root and still resolves an in-repo symlink", async () => {
      vi.mocked(realpath.native).mockImplementation(
        (
          _target: unknown,
          callback: (err: NodeJS.ErrnoException | null) => void
        ) => {
          callback(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
        }
      );

      const nodes = await readDirTree(dir, 2, dir);

      expect(nodes.find((n) => n.name === "plain")?.children).toEqual([
        expect.objectContaining({ name: "a.txt" }),
      ]);
      const nestedLink = nodes.find((n) => n.name === "nested-link");
      expect(nestedLink?.isNestedRepository).toBe(true);
    });

    // Native resolves the root to a different spelling (an 8.3 short root
    // expanding to long form, say); the symlink's own native call fails and
    // falls back to portable, left real. symlinkTarget must come from the
    // reconciled pair, not the raw mismatch, or it reads as a bogus "../"
    // path.
    it("computes an in-repo symlink target relative to the reconciled root, not a mismatched form", async () => {
      const resolvedDir = realpathSync.native(dir);
      const linkPath = join(resolvedDir, "nested-link");
      const expandedRoot = `${resolvedDir}-EXPANDED`;

      const actualFs = await vi.importActual<FsModule>("fs");
      vi.mocked(realpath.native).mockImplementation((target, callback) => {
        if (target === resolvedDir) {
          callback(null, expandedRoot);
          return;
        }
        if (target === linkPath) {
          callback(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
          return;
        }
        actualFs.realpath.native(target as string, callback);
      });

      const nodes = await readDirTree(resolvedDir, 2, resolvedDir);
      const link = nodes.find((n) => n.name === "nested-link");

      expect(link?.symlinkTarget).toBe("nested");
    });
  });
});

describe("readDirTree entry types", () => {
  it("f26625-1: types plain files and folders from the listing, re-checking only folders", async () => {
    const nodes = await readDirTree(plainOnlyDir, 2, plainOnlyDir);

    expect(nodes.map((n) => [n.name, n.type])).toEqual([
      ["src", "directory"],
      ["a.txt", "file"],
    ]);
    expect(nodes[0].children?.map((n) => [n.name, n.type])).toEqual([
      ["deep", "directory"],
      ["b.txt", "file"],
    ]);
    expect(entryLstatPaths().map((p) => basename(p))).toEqual(["src", "deep"]);
    expect(vi.mocked(readdir)).toHaveBeenCalledWith(plainOnlyDir, {
      withFileTypes: true,
    });
  });

  it("f26625-1: lstats symlinks and folders, never plain files", async () => {
    await readDirTree(dir, 0, dir);

    expect(
      entryLstatPaths()
        .map((p) => basename(p))
        .sort()
    ).toEqual([
      "broken-link",
      "dangling-link",
      "escape-link",
      "file-link",
      "meta-link",
      "nested",
      "nested-legacy",
      "nested-link",
      "plain",
      "plain-link",
      "with-git",
    ]);
  });

  it("f26625-2: lets lstat decide an entry the listing calls a symlink or cannot type", async () => {
    vi.mocked(readdir).mockResolvedValueOnce([
      // A folder reported as a symlink, as a Windows reparse point can be.
      fakeDirent("plain", "symlink"),
      // FUSE reporting no type at all.
      fakeDirent("z-file.txt", "unknown"),
      fakeDirent("nested-link", "unknown"),
      fakeDirent("vanished", "symlink"),
    ] as never);

    const nodes = await readDirTree(dir, 1, dir);

    expect(entryLstatPaths()).toEqual([
      join(dir, "plain"),
      join(dir, "z-file.txt"),
      join(dir, "nested-link"),
      join(dir, "vanished"),
    ]);
    const byName = Object.fromEntries(nodes.map((n) => [n.name, n]));
    expect(byName.plain.type).toBe("directory");
    expect(byName.plain.children?.map((c) => c.name)).toEqual(["a.txt"]);
    expect(byName["z-file.txt"].type).toBe("file");
    expect(byName["nested-link"]).toMatchObject({
      type: "symlink",
      symlinkTargetType: "directory",
      isNestedRepository: true,
    });
    expect(byName.vanished.type).toBe("other");
    expect(byName.vanished.error).toMatch(/ENOENT/);
  });

  it("re-checks a listed folder and never follows one swapped for a symlink", async () => {
    vi.mocked(readdir).mockResolvedValueOnce([
      fakeDirent("swapped-out", "directory"),
      fakeDirent("swapped-in", "directory"),
      fakeDirent("real", "directory"),
      fakeDirent("now-file", "directory"),
      fakeDirent("gone", "directory"),
    ] as never);

    const nodes = await readDirTree(swapDir, 2, swapDir);
    const byName = Object.fromEntries(nodes.map((n) => [n.name, n]));

    expect(byName["swapped-out"].type).toBe("symlink");
    expect(byName["swapped-out"].symlinkTargetType).toBe("other");
    expect(byName["swapped-out"].symlinkTarget).toBeUndefined();
    expect(byName["swapped-out"].children).toBeUndefined();

    expect(byName["swapped-in"]).toMatchObject({
      type: "symlink",
      symlinkTarget: "inside",
      symlinkTargetType: "directory",
    });
    expect(byName["swapped-in"].children?.map((c) => c.name)).toEqual([
      "i.txt",
    ]);

    expect(byName.real.type).toBe("directory");
    expect(byName.real.children?.map((c) => c.name)).toEqual(["r.txt"]);

    expect(byName["now-file"].type).toBe("file");
    expect(byName["now-file"].children).toBeUndefined();

    expect(byName.gone.type).toBe("other");
    expect(byName.gone.error).toMatch(/ENOENT/);
    expect(byName.gone.children).toBeUndefined();
  });

  it("f26625-2: keeps a per-entry error node when the typed listing fails on one entry", async () => {
    // Node lstats an unknown-type entry inside readdir and rejects the whole
    // call if that fails.
    const actual = await vi.importActual<FsPromisesModule>("fs/promises");
    vi.mocked(readdir).mockRejectedValueOnce(new Error("EIO: i/o error"));
    vi.mocked(lstat).mockImplementation(async (target, options) => {
      if (target === join(plainOnlyDir, "a.txt")) {
        throw new Error("EIO: i/o error");
      }
      return actual.lstat(target, options);
    });

    const nodes = await readDirTree(plainOnlyDir, 0, plainOnlyDir);

    expect(nodes).toStrictEqual([
      {
        name: "src",
        fullPath: join(plainOnlyDir, "src"),
        relativePath: "src",
        type: "directory",
      },
      {
        name: "a.txt",
        fullPath: join(plainOnlyDir, "a.txt"),
        relativePath: "a.txt",
        type: "other",
        error: "EIO: i/o error",
        sortsAfterFiles: true,
      },
    ]);
  });

  it("f26625-3: resolves in-repo links to their target and does not follow escaping, metadata or dangling ones", async () => {
    const nodes = await readDirTree(dir, 1, dir);
    const byName = Object.fromEntries(nodes.map((n) => [n.name, n]));

    expect(byName["plain-link"]).toMatchObject({
      type: "symlink",
      symlinkTarget: "plain",
      symlinkTargetType: "directory",
    });
    expect(byName["plain-link"].children?.map((c) => c.name)).toEqual([
      "a.txt",
    ]);
    expect(byName["file-link"]).toMatchObject({
      type: "symlink",
      symlinkTarget: "z-file.txt",
      symlinkTargetType: "file",
    });
    for (const name of ["escape-link", "meta-link", "dangling-link"]) {
      expect(byName[name].type).toBe("symlink");
      expect(byName[name].symlinkTargetType).toBe("other");
      expect(byName[name].symlinkTarget).toBeUndefined();
      expect(byName[name].children).toBeUndefined();
    }
  });

  it("f26625-4: produces the same names, types, order, flags and error nodes for the fixture", async () => {
    const actual = await vi.importActual<FsPromisesModule>("fs/promises");
    vi.mocked(lstat).mockImplementation(async (target, options) => {
      if (target === join(dir, "broken-link")) {
        throw new Error("EACCES: permission denied");
      }
      return actual.lstat(target, options);
    });

    const nodes = await readDirTree(dir, 2, dir);

    const at = (name: string) => ({
      name,
      fullPath: join(dir, name),
      relativePath: name,
    });
    const expected: FsNode[] = [
      { ...at("nested"), type: "directory", isNestedRepository: true },
      { ...at("nested-legacy"), type: "directory", isNestedRepository: true },
      {
        ...at("nested-link"),
        type: "symlink",
        symlinkTarget: "nested",
        symlinkTargetType: "directory",
        isNestedRepository: true,
      },
      {
        ...at("plain"),
        type: "directory",
        children: [
          {
            name: "a.txt",
            fullPath: join(dir, "plain", "a.txt"),
            relativePath: "plain/a.txt",
            type: "file",
          },
        ],
      },
      {
        ...at("plain-link"),
        type: "symlink",
        symlinkTarget: "plain",
        symlinkTargetType: "directory",
        children: [
          {
            name: "a.txt",
            fullPath: join(dir, "plain-link", "a.txt"),
            relativePath: "plain-link/a.txt",
            type: "file",
            isInsideSymlink: true,
          },
        ],
      },
      {
        ...at("with-git"),
        type: "directory",
        children: [
          {
            name: "b.txt",
            fullPath: join(dir, "with-git", "b.txt"),
            relativePath: "with-git/b.txt",
            type: "file",
          },
        ],
      },
      {
        ...at("file-link"),
        type: "symlink",
        symlinkTarget: "z-file.txt",
        symlinkTargetType: "file",
      },
      { ...at("z-file.txt"), type: "file" },
      {
        ...at("broken-link"),
        type: "other",
        error: "EACCES: permission denied",
        sortsAfterFiles: true,
      },
      {
        ...at("dangling-link"),
        type: "symlink",
        symlinkTargetType: "other",
        sortsAfterFiles: true,
      },
      {
        ...at("escape-link"),
        type: "symlink",
        symlinkTargetType: "other",
        sortsAfterFiles: true,
      },
      {
        ...at("meta-link"),
        type: "symlink",
        symlinkTargetType: "other",
        sortsAfterFiles: true,
      },
    ];
    expect(nodes).toStrictEqual(expected);
  });
});

describe("readDirTree with directory junctions", () => {
  let repo: string;
  let outside: string;

  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), "rdt-junction-"));
    outside = mkdtempSync(join(tmpdir(), "rdt-junction-outside-"));

    writeFileSync(join(outside, "host.txt"), "host");
    mkdirSync(join(outside, "sub"));
    writeFileSync(join(outside, "sub", "deep.txt"), "deep");
    symlinkSync(outside, join(repo, "out-junction"), "junction");

    mkdirSync(join(repo, "inner"));
    writeFileSync(join(repo, "inner", "i.txt"), "i");
    symlinkSync(join(repo, "inner"), join(repo, "in-junction"), "junction");

    mkdirSync(join(repo, "stale-out"));
    writeFileSync(join(repo, "stale-out", "s.txt"), "s");
    mkdirSync(join(repo, "stale-in"));
    writeFileSync(join(repo, "stale-in", "s.txt"), "s");
  });

  afterAll(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  it("exposes neither the target nor the children of a junction leaving the repository", async () => {
    const nodes = await readDirTree(repo, 3, repo);
    const out = nodes.find((n) => n.name === "out-junction");

    expect(out?.type).toBe("symlink");
    expect(out?.symlinkTargetType).toBe("other");
    expect(out?.symlinkTarget).toBeUndefined();
    expect(out?.children).toBeUndefined();
    expect(JSON.stringify(nodes)).not.toContain("host.txt");
    expect(JSON.stringify(nodes)).not.toContain("deep.txt");
    expect(JSON.stringify(nodes)).not.toContain(outside);
  });

  it("resolves a junction inside the repository to its target and lists its children", async () => {
    const nodes = await readDirTree(repo, 2, repo);
    const inside = nodes.find((n) => n.name === "in-junction");

    expect(inside).toMatchObject({
      type: "symlink",
      symlinkTarget: "inner",
      symlinkTargetType: "directory",
    });
    expect(inside?.children).toMatchObject([
      { name: "i.txt", type: "file", isInsideSymlink: true },
    ]);
  });

  it("does not follow a junction that replaces a listed directory, out of the repository", async () => {
    const actual = await vi.importActual<FsPromisesModule>("fs/promises");
    vi.mocked(readdir).mockImplementationOnce((async (
      target: string,
      options: never
    ) => {
      const listing = await actual.readdir(target, options);
      rmSync(join(repo, "stale-out"), { recursive: true, force: true });
      symlinkSync(outside, join(repo, "stale-out"), "junction");
      return listing;
    }) as never);

    const nodes = await readDirTree(repo, 3, repo);
    const stale = nodes.find((n) => n.name === "stale-out");

    expect(stale?.type).toBe("symlink");
    expect(stale?.symlinkTargetType).toBe("other");
    expect(stale?.symlinkTarget).toBeUndefined();
    expect(stale?.children).toBeUndefined();
    expect(JSON.stringify(nodes)).not.toContain("host.txt");
  });

  it("validates a junction that replaces a listed directory, into the repository", async () => {
    const actual = await vi.importActual<FsPromisesModule>("fs/promises");
    vi.mocked(readdir).mockImplementationOnce((async (
      target: string,
      options: never
    ) => {
      const listing = await actual.readdir(target, options);
      rmSync(join(repo, "stale-in"), { recursive: true, force: true });
      symlinkSync(join(repo, "inner"), join(repo, "stale-in"), "junction");
      return listing;
    }) as never);

    const nodes = await readDirTree(repo, 2, repo);
    const stale = nodes.find((n) => n.name === "stale-in");

    expect(stale).toMatchObject({
      type: "symlink",
      symlinkTarget: "inner",
      symlinkTargetType: "directory",
    });
    expect(stale?.children?.map((c) => c.name)).toEqual(["i.txt"]);
  });
});

describe("readDirPage pagination", () => {
  let pageDir: string;

  beforeAll(() => {
    pageDir = realpathSync(mkdtempSync(join(tmpdir(), "rdt-page-")));
    for (let i = 0; i < 4; i++) {
      mkdirSync(join(pageDir, `dir${i}`));
      mkdirSync(join(pageDir, `dir${i}`, ".lore"));
    }
    for (let i = 0; i < 8; i++) {
      writeFileSync(join(pageDir, `file${i}.txt`), "x");
    }
    mkdirSync(join(pageDir, ".git"));
  });

  afterAll(() => {
    rmSync(pageDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    vi.mocked(lstat).mockClear();
  });

  it("returns a bounded slice with the total entry count", async () => {
    const page = await readDirPage(pageDir, 0, pageDir, false, undefined, {
      offset: 0,
      limit: 5,
    });

    expect(page.entries).toHaveLength(5);
    expect(page.totalCount).toBe(12);
  });

  it("keeps folders-then-files order stable across pages", async () => {
    const names: string[] = [];
    for (let offset = 0; offset < 12; offset += 5) {
      const page = await readDirPage(pageDir, 0, pageDir, false, undefined, {
        offset,
        limit: 5,
      });
      names.push(...page.entries.map((n) => n.name));
    }

    expect(names).toEqual([
      "dir0",
      "dir1",
      "dir2",
      "dir3",
      ...[0, 1, 2, 3, 4, 5, 6, 7].map((i) => `file${i}.txt`),
    ]);
  });

  it("only checks entries inside the requested slice", async () => {
    await readDirPage(pageDir, 0, pageDir, false, undefined, {
      offset: 4,
      limit: 3,
    });

    expect(vi.mocked(lstat)).not.toHaveBeenCalled();

    await readDirPage(pageDir, 0, pageDir, false, undefined, {
      offset: 0,
      limit: 2,
    });

    const checked = vi
      .mocked(lstat)
      .mock.calls.map(([target]) => basename(String(target)));
    expect(checked.filter((n) => n.startsWith("dir"))).toEqual([
      "dir0",
      "dir1",
    ]);
  });

  it("returns an empty slice past the end", async () => {
    const page = await readDirPage(pageDir, 0, pageDir, false, undefined, {
      offset: 100,
      limit: 5,
    });

    expect(page).toEqual({ entries: [], totalCount: 12 });
  });

  // Creating and removing thousands of entries can exceed five seconds on Windows under coverage.
  it("defaults and clamps the page size", async () => {
    const big = mkdtempSync(join(tmpdir(), "rdt-big-"));
    try {
      for (let i = 0; i < MAX_LISTING_PAGE_SIZE + 5; i++) {
        writeFileSync(join(big, `f${i}`), "");
      }
      const defaulted = await readDirPage(big, 0, big);
      expect(defaulted.entries).toHaveLength(DEFAULT_LISTING_PAGE_SIZE);
      const clamped = await readDirPage(big, 0, big, false, undefined, {
        limit: 1_000_000,
      });
      expect(clamped.entries).toHaveLength(MAX_LISTING_PAGE_SIZE);
      expect(clamped.totalCount).toBe(MAX_LISTING_PAGE_SIZE + 5);
    } finally {
      rmSync(big, { recursive: true, force: true });
    }
  }, 20_000);

  it("bounds pre-slice lstat calls when a directory has many symlinks", async () => {
    const many = mkdtempSync(join(tmpdir(), "rdt-links-"));
    try {
      const target = join(many, "target.txt");
      writeFileSync(target, "x");
      for (let i = 0; i < 520; i++) {
        symlinkSync(target, join(many, `link-${String(i).padStart(4, "0")}`));
      }
      vi.mocked(lstat).mockClear();
      const page = await readDirPage(many, 0, many, false, undefined, {
        offset: 0,
        limit: 5,
      });
      expect(page.entries).toHaveLength(5);
      expect(page.totalCount).toBe(521);
      expect(vi.mocked(lstat).mock.calls.length).toBeLessThanOrEqual(10);
    } finally {
      rmSync(many, { recursive: true, force: true });
    }
  }, 20_000);

  it("keeps page order equal to display order above the symlink probe cap", async () => {
    const mixed = realpathSync(mkdtempSync(join(tmpdir(), "rdt-mixed-")));
    try {
      mkdirSync(join(mixed, "folder"));
      writeFileSync(join(mixed, "file10.txt"), "x");
      writeFileSync(join(mixed, "file2.txt"), "x");
      symlinkSync(join(mixed, "folder"), join(mixed, "a-dir-link"), "dir");
      for (let i = 0; i < 520; i++) {
        symlinkSync(
          join(mixed, "file2.txt"),
          join(mixed, `link-${String(i).padStart(4, "0")}`)
        );
      }

      const entries: FsNode[] = [];
      for (let offset = 0; offset < 524; offset += 200) {
        const page = await readDirPage(mixed, 0, mixed, false, undefined, {
          offset,
          limit: 200,
        });
        entries.push(...page.entries);
      }

      expect(entries.slice(0, 4).map((n) => n.name)).toEqual([
        "folder",
        "file2.txt",
        "file10.txt",
        "a-dir-link",
      ]);
      expect(entries[3].symlinkTargetType).toBe("directory");
      expect(entries.slice(3).every((n) => n.sortsAfterFiles)).toBe(true);
      expect(entries.slice(0, 3).some((n) => n.sortsAfterFiles)).toBe(false);
    } finally {
      rmSync(mixed, { recursive: true, force: true });
    }
  }, 20_000);
});
