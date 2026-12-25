// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import {
  lstatSync,
  mkdtempSync,
  mkdirSync,
  realpath,
  realpathSync,
  rmSync,
  stat,
  symlinkSync,
  writeFileSync,
} from "fs";
import os from "os";
import path from "path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  clearRealpathRootCache,
  isPathInside,
  isPhysicallyInside,
  isReconciledPathEqual,
  isRealPathInside,
  isRealPathInsideRoot,
  isRealPathInsideRootSync,
  reconcileRealPaths,
  resolveInsideDirectory,
} from "../resolveInsideDirectory";

import type * as FsModuleNs from "fs";

type FsModule = typeof FsModuleNs;

// realpath.native is wrapped (not replaced) so a test can simulate a VFS
// mount (SWFS, FUSE) that rejects the native call while the portable
// one keeps working, without disturbing every other test's real syscalls.
// stat is wrapped too, so a test can give a fictional path the identity of
// a real one, standing in for an alias nothing on this filesystem backs.
// realpathSync.native and lstatSync are wrapped the same way, for
// isRealPathInside's sync VFS fallback.
vi.mock("fs", async (importOriginal) => {
  const actual = await importOriginal<FsModule>();
  const realpathMock = vi.fn(actual.realpath) as typeof actual.realpath & {
    native: typeof actual.realpath.native;
  };
  realpathMock.native = vi.fn(actual.realpath.native);
  const realpathSyncMock = vi.fn(
    actual.realpathSync
  ) as typeof actual.realpathSync & {
    native: typeof actual.realpathSync.native;
  };
  realpathSyncMock.native = vi.fn(actual.realpathSync.native);
  return {
    ...actual,
    realpath: realpathMock,
    realpathSync: realpathSyncMock,
    lstatSync: vi.fn(actual.lstatSync),
    stat: vi.fn(actual.stat),
  };
});

// Lexical-layer behavior. Uses a non-existent root with lexicalOnly so no
// realpath syscall runs (the realpath layer is exercised separately below).
describe("resolveInsideDirectory (lexical)", () => {
  const root = "/repo";
  const lex = { lexicalOnly: true } as const;

  it("resolves path with leading slash", async () => {
    expect(await resolveInsideDirectory(root, "/README.md", lex)).toBe(
      path.resolve(root, "README.md")
    );
  });

  it("resolves path without leading slash", async () => {
    expect(await resolveInsideDirectory(root, "README.md", lex)).toBe(
      path.resolve(root, "README.md")
    );
  });

  it("resolves nested path without leading slash", async () => {
    expect(await resolveInsideDirectory(root, "src/index.ts", lex)).toBe(
      path.resolve(root, "src/index.ts")
    );
  });

  it("throws on path traversal", async () => {
    await expect(
      resolveInsideDirectory(root, "/../etc/passwd", lex)
    ).rejects.toThrow("Path escapes directory");
  });

  it("throws on path traversal without leading slash", async () => {
    await expect(
      resolveInsideDirectory(root, "../etc/passwd", lex)
    ).rejects.toThrow("Path escapes directory");
  });

  it("resolves root path", async () => {
    expect(await resolveInsideDirectory(root, "/", lex)).toBe(
      path.resolve(root)
    );
  });

  it("rejects a non-string path", async () => {
    await expect(
      // @ts-expect-error testing untrusted-renderer input
      resolveInsideDirectory(root, { toString: () => "/etc/passwd" }, lex)
    ).rejects.toThrow("Path is not a string");
  });

  it("rejects a path containing a null byte", async () => {
    await expect(
      resolveInsideDirectory(root, "README\0.md", lex)
    ).rejects.toThrow("null byte");
  });
});

// Realpath/symlink-escape layer (the default). Exercises real on-disk symlinks.
describe("resolveInsideDirectory (realpath)", () => {
  let root: string;
  let outside: string;

  beforeEach(() => {
    // realpathSync.native to collapse macOS's /var -> /private/var symlink AND
    // restore on-disk casing up front, matching how the resolver canonicalizes.
    root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "ridt-")));
    outside = realpathSync.native(
      mkdtempSync(path.join(os.tmpdir(), "ridt-out-"))
    );
    mkdirSync(path.join(root, "src"));
    writeFileSync(path.join(root, "src", "index.ts"), "x");
    writeFileSync(path.join(outside, "secret.txt"), "s");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
    // Each test uses a fresh tmp root; drop cached realpaths between them.
    clearRealpathRootCache();
  });

  it("resolves a normal in-repo file", async () => {
    expect(await resolveInsideDirectory(root, "src/index.ts")).toBe(
      path.join(root, "src", "index.ts")
    );
  });

  it("throws when a symlink points outside the repo", async () => {
    symlinkSync(outside, path.join(root, "escape"));
    // "escape/secret.txt" is lexically inside root but realpaths outside.
    await expect(
      resolveInsideDirectory(root, "escape/secret.txt")
    ).rejects.toThrow("Path escapes directory");
  });

  it("throws when a symlinked directory points outside the repo", async () => {
    symlinkSync(outside, path.join(root, "link"));
    await expect(resolveInsideDirectory(root, "link")).rejects.toThrow(
      "Path escapes directory"
    );
  });

  it("allows an in-repo symlink and returns the lexical (link) path", async () => {
    symlinkSync(path.join(root, "src"), path.join(root, "src-link"));
    // The realpath check passes (resolves to root/src), but we return the
    // lexical path so callers operate on the link, not its target.
    expect(await resolveInsideDirectory(root, "src-link/index.ts")).toBe(
      path.join(root, "src-link", "index.ts")
    );
  });

  it("throws for a missing file by default", async () => {
    await expect(
      resolveInsideDirectory(root, "does/not/exist.ts")
    ).rejects.toThrow();
  });

  it("allows a missing in-repo file when allowMissing is set", async () => {
    expect(
      await resolveInsideDirectory(root, "src/new-file.ts", {
        allowMissing: true,
      })
    ).toBe(path.join(root, "src", "new-file.ts"));
  });

  it("blocks a write through a symlinked ancestor even when the leaf is missing", async () => {
    symlinkSync(outside, path.join(root, "linkdir"));
    // linkdir resolves outside; the not-yet-created leaf must not let it slip through.
    await expect(
      resolveInsideDirectory(root, "linkdir/new-file.ts", {
        allowMissing: true,
      })
    ).rejects.toThrow("Path escapes directory");
  });

  it("allows a missing leaf under an existing file path (ENOTDIR ancestor walk)", async () => {
    // The leaf's parent is a regular file: realpath of the leaf throws ENOTDIR,
    // not ENOENT. The ancestor walk must climb past it to the real directory
    // and still resolve as in-repo rather than rethrowing the raw errno.
    expect(
      await resolveInsideDirectory(root, "src/index.ts/child.ts", {
        allowMissing: true,
      })
    ).toBe(path.join(root, "src", "index.ts", "child.ts"));
  });

  it("rethrows ELOOP from a symlink loop instead of treating it as missing", async () => {
    symlinkSync(path.join(root, "b"), path.join(root, "a"));
    symlinkSync(path.join(root, "a"), path.join(root, "b"));
    // A loop is not "missing" — allowMissing only recovers ENOENT/ENOTDIR, so
    // the caller (which wraps reads in try/catch) sees the real error.
    await expect(
      resolveInsideDirectory(root, "a", { allowMissing: true })
    ).rejects.toThrow(expect.objectContaining({ code: "ELOOP" }));
  });

  it("skips the realpath check under lexicalOnly", async () => {
    symlinkSync(outside, path.join(root, "escape"));
    // Lexically inside root; lexicalOnly returns it without following the link.
    expect(
      await resolveInsideDirectory(root, "escape/secret.txt", {
        lexicalOnly: true,
      })
    ).toBe(path.join(root, "escape", "secret.txt"));
  });
});

// A VFS mount (SWFS on Windows, FUSE on Linux) can reject the
// native realpath call with ENOENT while the portable one, readdir and
// lstat all succeed on the same path. Simulates that by failing only the
// mocked native call.
describe("resolveInsideDirectory (native realpath rejects on a VFS mount)", () => {
  let root: string;
  // Only the escape test creates this; cleaned up here (not inline in the
  // test body) so a failing assertion can't leak the tmpdir.
  let outside: string | undefined;

  beforeEach(() => {
    root = realpathSync.native(
      mkdtempSync(path.join(os.tmpdir(), "ridt-vfs-"))
    );
    writeFileSync(path.join(root, "README.md"), "x");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    if (outside) rmSync(outside, { recursive: true, force: true });
    outside = undefined;
    clearRealpathRootCache();
    // Reset, not clear: clear only drops call history, so the always-failing
    // mockImplementation the escape test sets below would otherwise survive
    // into every later test in this file.
    vi.mocked(realpath.native).mockReset();
  });

  it("falls back to the portable realpath and still resolves the path", async () => {
    vi.mocked(realpath.native).mockImplementationOnce(
      (_target, callback: (err: NodeJS.ErrnoException | null) => void) => {
        callback(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
      }
    );

    expect(await resolveInsideDirectory(root, "README.md")).toBe(
      path.join(root, "README.md")
    );
  });

  it("does not fall back to the portable call for a path that is genuinely missing", async () => {
    const actualFs = await vi.importActual<FsModule>("fs");
    const missingPath = path.join(root, "does", "not", "exist.md");
    // Root still resolves for real; only the missing leaf is intercepted, so
    // this isolates "ENOENT because genuinely missing" from the VFS case
    // above ("ENOENT despite existing") without touching the root lookup.
    vi.mocked(realpath.native).mockImplementation((target, callback) => {
      if (target === missingPath) {
        callback(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
        return;
      }
      actualFs.realpath.native(target as string, callback);
    });
    const portable = vi.mocked(realpath);
    const portableCallsBefore = portable.mock.calls.length;

    await expect(
      resolveInsideDirectory(root, "does/not/exist.md")
    ).rejects.toThrow(expect.objectContaining({ code: "ENOENT" }));

    // lstat on a genuinely missing path fails too, so the slow portable
    // round-trip (the whole point of skipping it on SMB) never runs.
    expect(portable.mock.calls.length).toBe(portableCallsBefore);
  });

  it("still rejects a path that escapes the root once resolved", async () => {
    outside = realpathSync.native(
      mkdtempSync(path.join(os.tmpdir(), "ridt-vfs-out-"))
    );
    writeFileSync(path.join(outside, "secret.txt"), "s");
    symlinkSync(outside, path.join(root, "escape"));
    vi.mocked(realpath.native).mockImplementation(
      (
        _target: unknown,
        callback: (err: NodeJS.ErrnoException | null) => void
      ) => {
        callback(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
      }
    );

    await expect(
      resolveInsideDirectory(root, "escape/secret.txt")
    ).rejects.toThrow("Path escapes directory");
  });
});

// Simulated by mocking both calls directly: there's no real filesystem quirk
// to reproduce the native/portable form divergence with on macOS/Linux. The
// direction matters: native expands an 8.3 short name to long form, while
// portable only ever preserves whatever spelling it's given (see
// reconcileRealPaths for why that means reconciling the originals, not the
// already-resolved values).
describe("isRealPathInsideRoot / reconcileRealPaths / isReconciledPathEqual (root and child resolved through different methods)", () => {
  afterEach(() => {
    vi.mocked(realpath.native).mockReset();
    vi.mocked(realpath).mockReset();
  });

  const directory = path.resolve("/Volumes/SWFS/SHORT~1");
  const longRootForm = path.resolve("/Volumes/SWFS/LongRepoName");
  const childOriginal = path.join(directory, "file.txt");

  function mockDivergentForms() {
    // Native expands the short root form but fails for the child, standing
    // in for the VFS mount rejecting resolution there specifically.
    vi.mocked(realpath.native).mockImplementation(
      (
        target: unknown,
        callback: (err: NodeJS.ErrnoException | null, resolved?: string) => void
      ) => {
        if (target === directory) {
          callback(null, longRootForm);
        } else {
          callback(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
        }
      }
    );
    // Portable preserves whatever spelling it's given, short or long.
    vi.mocked(realpath).mockImplementation(
      (
        target: unknown,
        callback: (err: NodeJS.ErrnoException | null, resolved?: string) => void
      ) => {
        callback(null, target as string);
      }
    );
  }

  it("recognizes a child as inside when only the child fell back to the portable call", async () => {
    mockDivergentForms();

    expect(
      await isRealPathInsideRoot(
        directory,
        longRootForm,
        childOriginal,
        childOriginal
      )
    ).toBe(true);
  });

  it("still rejects a target that is genuinely outside, even after reconciling", async () => {
    mockDivergentForms();
    const elsewhere = path.resolve("/Volumes/SWFS/Elsewhere/file.txt");

    expect(
      await isRealPathInsideRoot(directory, longRootForm, elsewhere, elsewhere)
    ).toBe(false);
  });

  it("returns the pair reconciled from the originals, not the raw mismatched one", async () => {
    mockDivergentForms();

    expect(
      await reconcileRealPaths(
        directory,
        longRootForm,
        childOriginal,
        childOriginal
      )
    ).toEqual({ realRoot: directory, realTarget: childOriginal });
  });

  // expected is built from realRoot (the long form), mirroring
  // `path.join(root, scope, name)` in production.
  it("isReconciledPathEqual: matches when only the target fell back to the portable call", async () => {
    mockDivergentForms();
    const expected = path.join(longRootForm, "file.txt");

    expect(
      await isReconciledPathEqual(
        directory,
        longRootForm,
        expected,
        childOriginal,
        childOriginal
      )
    ).toBe(true);
  });

  it("isReconciledPathEqual: still rejects a target that is a different real file", async () => {
    mockDivergentForms();
    const expected = path.join(longRootForm, "file.txt");
    const otherOriginal = path.join(directory, "other.txt");

    expect(
      await isReconciledPathEqual(
        directory,
        longRootForm,
        expected,
        otherOriginal,
        otherOriginal
      )
    ).toBe(false);
  });
});

// reconcileRealPaths needs target to share root's literal prefix before
// resolution; isPhysicallyInside doesn't, so these cover the case where it
// genuinely never did (an independently supplied path checked against a
// protected root), which the describe block above cannot reach.
describe("isPhysicallyInside (identity, not spelling)", () => {
  let root: string;
  let outside: string;

  beforeEach(() => {
    root = realpathSync.native(
      mkdtempSync(path.join(os.tmpdir(), "ipi-root-"))
    );
    outside = realpathSync.native(
      mkdtempSync(path.join(os.tmpdir(), "ipi-out-"))
    );
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
    vi.mocked(stat).mockReset();
  });

  it("recognizes a real nested child", async () => {
    const child = path.join(root, "nested", "file.txt");
    mkdirSync(path.dirname(child), { recursive: true });
    writeFileSync(child, "");

    expect(await isPhysicallyInside(root, child)).toBe(true);
  });

  // The alias and the child share no literal prefix at all, standing in for
  // a protected root configured under a different spelling than the one a
  // picker or a dropped file's path happens to use.
  it("recognizes a root reached through an alias sharing no literal prefix with the child", async () => {
    const alias = path.join(outside, "root-alias");
    symlinkSync(root, alias);
    const child = path.join(root, "nested", "file.txt");
    mkdirSync(path.dirname(child), { recursive: true });
    writeFileSync(child, "");

    expect(await isPhysicallyInside(alias, child)).toBe(true);
  });

  it("rejects a target that is genuinely outside", async () => {
    expect(await isPhysicallyInside(root, outside)).toBe(false);
  });

  it("fails closed when root does not exist", async () => {
    expect(await isPhysicallyInside(path.join(root, "missing"), root)).toBe(
      false
    );
  });

  // Unproven, not confirmed outside (see isPhysicallyInside's own comment):
  // unlike root not existing, which proves there's nothing to contain.
  it("fails closed (true, not false) when an ancestor goes missing mid-walk", async () => {
    expect(await isPhysicallyInside(root, path.join(root, "missing"))).toBe(
      true
    );
  });

  it("fails closed (true, not false) when the filesystem reports no usable inode for root", async () => {
    const actualFs = await vi.importActual<FsModule>("fs");
    const rootStats = actualFs.statSync(root);

    vi.mocked(stat).mockImplementation((target, callback) => {
      if (target === root) {
        callback(null, { ...rootStats, ino: 0 } as FsModuleNs.Stats);
        return;
      }
      actualFs.stat(target as string, callback);
    });

    expect(await isPhysicallyInside(root, root)).toBe(true);
  });

  // Demonstrates the precondition isPhysicallyInside documents: an
  // unresolved intermediate symlink in target can step the ancestor walk
  // off the real tree it leads to.
  it("misses containment through an unresolved intermediate symlink, by design", async () => {
    const nested = path.join(root, "nested");
    mkdirSync(nested);
    const file = path.join(nested, "file.txt");
    writeFileSync(file, "");
    const link = path.join(outside, "link");
    symlinkSync(nested, link);
    const unresolved = path.join(link, "file.txt");

    expect(await isPhysicallyInside(root, unresolved)).toBe(false);
    // The same file, pre-resolved, is recognized correctly.
    expect(await isPhysicallyInside(root, file)).toBe(true);
  });
});

describe("isPathInside", () => {
  const root = path.resolve("/repo");

  it("treats the root itself as inside", () => {
    expect(isPathInside(root, root)).toBe(true);
  });

  it("treats a child as inside", () => {
    expect(isPathInside(root, path.join(root, "src", "index.ts"))).toBe(true);
  });

  it("rejects a sibling with a shared prefix", () => {
    expect(isPathInside(root, path.resolve("/repo-evil/x"))).toBe(false);
  });

  it("does not synthesize a double separator when root is the filesystem root", () => {
    // root === path.sep already ends in a separator; "/etc" must count as
    // inside "/" rather than being rejected by a "//" boundary.
    expect(isPathInside(path.sep, path.join(path.sep, "etc"))).toBe(true);
  });
});

describe("isRealPathInside", () => {
  let root: string;
  let outside: string;

  beforeEach(() => {
    // Not realpath'd: the helper must resolve both sides itself, or macOS's
    // /var -> /private/var would read as an escape.
    root = mkdtempSync(path.join(os.tmpdir(), "irpi-"));
    outside = realpathSync.native(
      mkdtempSync(path.join(os.tmpdir(), "irpi-out-"))
    );
    mkdirSync(path.join(root, "src"));
    writeFileSync(path.join(root, "src", "index.ts"), "x");
    writeFileSync(path.join(outside, "secret.txt"), "s");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
    vi.mocked(realpathSync.native).mockReset();
    vi.mocked(lstatSync).mockReset();
  });

  it("accepts a real file under an unresolved root", () => {
    expect(isRealPathInside(root, path.join(root, "src", "index.ts"))).toBe(
      true
    );
  });

  // The dev-link built-output check runs synchronously (require() can't
  // await), so this has to fall back without going async, unlike the
  // helpers above it in this file.
  it("accepts a real file when the native call rejects, as on a VFS mount", async () => {
    const file = path.join(root, "src", "index.ts");
    const actualFs = await vi.importActual<FsModule>("fs");

    vi.mocked(realpathSync.native).mockImplementation((target: unknown) => {
      if (target === file) {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      }
      return actualFs.realpathSync.native(target as string);
    });

    expect(isRealPathInside(root, file)).toBe(true);
  });

  it("accepts a file reached through a symlink that stays inside", () => {
    symlinkSync(path.join(root, "src"), path.join(root, "src-link"));
    expect(
      isRealPathInside(root, path.join(root, "src-link", "index.ts"))
    ).toBe(true);
  });

  it("rejects a file reached through a symlinked directory pointing out", () => {
    symlinkSync(outside, path.join(root, "escape"));
    expect(
      isRealPathInside(root, path.join(root, "escape", "secret.txt"))
    ).toBe(false);
  });

  it("rejects a symlinked file pointing out", () => {
    symlinkSync(path.join(outside, "secret.txt"), path.join(root, "leaf"));
    expect(isRealPathInside(root, path.join(root, "leaf"))).toBe(false);
  });

  it("fails closed when the target cannot be resolved", () => {
    // Nothing on disk to judge, so containment is unproven, not granted.
    expect(isRealPathInside(root, path.join(root, "missing.ts"))).toBe(false);
  });

  it("fails closed when the root cannot be resolved", () => {
    expect(
      isRealPathInside(path.join(root, "gone"), path.join(root, "src"))
    ).toBe(false);
  });

  // Mirrors the "different methods" cases in isRealPathInsideRootSync below:
  // root and target resolve independently, so one can fall back to the
  // portable call while the other stays native, leaving them in different
  // spellings of the same real path (e.g. Windows 8.3 short names) that a
  // plain isPathInside on the two fallback results would misread as an
  // escape. isRealPathInside must reconcile the same way, not just fall back.
  it("recognizes a target as inside when only the root fell back to the portable call", () => {
    const directory = path.resolve("/Volumes/SWFS/SHORT~1");
    const childOriginal = path.join(directory, "file.txt");
    // Native expands the short form for anything it resolves directly
    // (the target), but is made to reject the root itself, as a VFS mount
    // rejecting only some paths would.
    const childNativeForm = path.resolve("/Volumes/SWFS/LongRepoName/file.txt");

    vi.mocked(realpathSync.native).mockImplementation((target: unknown) => {
      if (target === directory) {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      }
      return childNativeForm;
    });
    vi.mocked(lstatSync).mockImplementation(
      () => ({}) as ReturnType<typeof lstatSync>
    );
    // Portable never expands short names, so it preserves whatever spelling
    // its input already had on both sides.
    vi.mocked(realpathSync).mockImplementation(
      (target: unknown) => target as string
    );

    expect(isRealPathInside(directory, childOriginal)).toBe(true);
  });
});

describe("isRealPathInsideRootSync (root and child resolved through different methods)", () => {
  afterEach(() => {
    vi.mocked(realpathSync.native).mockReset();
    vi.mocked(realpathSync).mockReset();
  });

  const directory = path.resolve("/Volumes/SWFS/SHORT~1");
  const longRootForm = path.resolve("/Volumes/SWFS/LongRepoName");
  const childOriginal = path.join(directory, "file.txt");

  function mockDivergentFormsSync() {
    vi.mocked(realpathSync.native).mockImplementation((target: unknown) => {
      if (target === directory) return longRootForm;
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    vi.mocked(realpathSync).mockImplementation(
      (target: unknown) => target as string
    );
  }

  it("recognizes a child as inside when only the child fell back to the portable call", () => {
    mockDivergentFormsSync();

    expect(
      isRealPathInsideRootSync(
        directory,
        longRootForm,
        childOriginal,
        childOriginal
      )
    ).toBe(true);
  });

  it("still rejects a target that is genuinely outside, even after reconciling", () => {
    mockDivergentFormsSync();
    const elsewhere = path.resolve("/Volumes/SWFS/Elsewhere/file.txt");

    expect(
      isRealPathInsideRootSync(directory, longRootForm, elsewhere, elsewhere)
    ).toBe(false);
  });

  it("fails closed when the portable call cannot resolve either side", () => {
    vi.mocked(realpathSync).mockImplementation(() => {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });

    expect(
      isRealPathInsideRootSync(
        directory,
        longRootForm,
        childOriginal,
        childOriginal
      )
    ).toBe(false);
  });
});
