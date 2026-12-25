// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import { existsSync, readdirSync } from "fs";
import { lstat, mkdir, mkdtemp, rm, symlink, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  beginCloneAttempt,
  deletePartialCloneTarget,
  endCloneAttempt,
  scopedCloneOwner,
} from "./cloneTargets";

import type * as FsPromises from "fs/promises";

vi.mock("fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof FsPromises>();
  return { ...fs, lstat: vi.fn(fs.lstat) };
});

let root: string;

// One clone request's failed attempt, leaving cleanup authorised.
function failedAttempt(target: string, owner = "owner-a"): void {
  beginCloneAttempt(target, owner);
  endCloneAttempt(target, owner, false);
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "clone-targets-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("deletePartialCloneTarget", () => {
  it("removes an incomplete clone directory that no repository check would accept", async () => {
    const target = join(root, "repo");
    failedAttempt(target);
    await mkdir(join(target, "partial"), { recursive: true });
    await writeFile(join(target, "partial", "chunk"), "half a download");

    await deletePartialCloneTarget(target, "owner-a");

    expect(existsSync(target)).toBe(false);
  });

  it("refuses a path no clone was registered for", async () => {
    const outsider = join(root, "not-a-clone");
    await mkdir(outsider);

    await expect(deletePartialCloneTarget(outsider, "owner-a")).rejects.toThrow(
      /no clone wrote to this path/
    );
    expect(existsSync(outsider)).toBe(true);
  });

  it("refuses a target that already held files when the clone started", async () => {
    const target = join(root, "has-user-data");
    await mkdir(target);
    await writeFile(join(target, "keep.txt"), "user data");
    failedAttempt(target);

    await expect(deletePartialCloneTarget(target, "owner-a")).rejects.toThrow(
      /already held files/
    );
    expect(existsSync(join(target, "keep.txt"))).toBe(true);
  });

  it("empties but keeps a folder the user created before the clone", async () => {
    const target = join(root, "empty");
    await mkdir(target);
    failedAttempt(target);
    await mkdir(join(target, ".lore"));
    await writeFile(join(target, "chunk"), "half a download");

    await deletePartialCloneTarget(target, "owner-a");

    expect(existsSync(target)).toBe(true);
    expect(readdirSync(target)).toEqual([]);
  });

  it("keeps the first ownership verdict when a retry re-registers the target", async () => {
    const target = join(root, "retried");
    failedAttempt(target);
    await mkdir(target);
    await writeFile(join(target, "chunk"), "attempt 1");
    failedAttempt(target);

    await deletePartialCloneTarget(target, "owner-a");

    expect(existsSync(target)).toBe(false);
  });

  it("treats an already-removed target as cleaned up", async () => {
    const target = join(root, "gone");
    failedAttempt(target);

    await expect(
      deletePartialCloneTarget(target, "owner-a")
    ).resolves.toBeUndefined();
  });

  it("refuses to recurse through a symlinked target", async () => {
    const outside = join(root, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "keep.txt"), "not ours");
    const target = join(root, "link");
    failedAttempt(target);
    await symlink(outside, target);

    await expect(deletePartialCloneTarget(target, "owner-a")).rejects.toThrow(
      /not a plain directory/
    );
    expect(existsSync(join(outside, "keep.txt"))).toBe(true);
  });

  it("drops the cleanup authority once a clone has finished", async () => {
    const target = join(root, "finished");
    beginCloneAttempt(target, "owner-a");
    await mkdir(target);
    endCloneAttempt(target, "owner-a", true);

    await expect(deletePartialCloneTarget(target, "owner-a")).rejects.toThrow(
      /no clone wrote to this path/
    );
    expect(existsSync(target)).toBe(true);
  });

  it("consumes the registration, so a second cleanup is refused", async () => {
    const target = join(root, "once");
    failedAttempt(target);
    await mkdir(target);

    await deletePartialCloneTarget(target, "owner-a");

    await expect(deletePartialCloneTarget(target, "owner-a")).rejects.toThrow(
      /no clone wrote to this path/
    );
  });

  it("rethrows lstat failures other than a missing target and keeps authority", async () => {
    const target = join(root, "repo");
    failedAttempt(target);
    // Walking through a regular file can yield ENOENT on Windows.
    const error = Object.assign(new Error("ENOTDIR"), { code: "ENOTDIR" });
    vi.mocked(lstat).mockRejectedValueOnce(error).mockRejectedValueOnce(error);

    await expect(deletePartialCloneTarget(target, "owner-a")).rejects.toBe(
      error
    );
    // Authority survives, so the renderer can retry the cleanup.
    await expect(deletePartialCloneTarget(target, "owner-a")).rejects.toBe(
      error
    );
  });

  it("recreates an emptied folder with its original mode", async () => {
    const target = join(root, "mode");
    await mkdir(target, { mode: 0o750 });
    const originalMode = (await lstat(target)).mode & 0o777;
    failedAttempt(target);
    await writeFile(join(target, "chunk"), "half a download");

    await deletePartialCloneTarget(target, "owner-a");

    expect((await lstat(target)).mode & 0o777).toBe(originalMode);
  });
});

describe("clone target ownership", () => {
  it("refuses a second request while the first is still writing", async () => {
    const target = join(root, "contested");
    beginCloneAttempt(target, "owner-a");

    expect(beginCloneAttempt(target, "owner-b")).toMatch(
      /Another clone is already writing/
    );
  });

  it("does not let a rejected competing request delete the owner's files", async () => {
    const target = join(root, "contested");
    beginCloneAttempt(target, "owner-a");
    await mkdir(target);
    await writeFile(join(target, "chunk"), "owner a's download");

    // Owner B passed preflight too, was refused, and its failure handler runs.
    expect(beginCloneAttempt(target, "owner-b")).toBeDefined();
    endCloneAttempt(target, "owner-b", false);
    await expect(deletePartialCloneTarget(target, "owner-b")).rejects.toThrow(
      /another clone owns this path/
    );

    // Even the owner can't clean up while its own attempt is in flight.
    await expect(deletePartialCloneTarget(target, "owner-a")).rejects.toThrow(
      /another clone owns this path/
    );
    expect(existsSync(join(target, "chunk"))).toBe(true);
  });

  it("ignores a competing request's success so it cannot release the owner", async () => {
    const target = join(root, "contested");
    beginCloneAttempt(target, "owner-a");
    endCloneAttempt(target, "owner-b", true);
    endCloneAttempt(target, "owner-a", false);
    await mkdir(target);

    await deletePartialCloneTarget(target, "owner-a");

    expect(existsSync(target)).toBe(false);
  });

  it("lets a later request take over an idle target whose cleanup failed", async () => {
    const target = join(root, "stale");
    failedAttempt(target, "owner-a");
    await mkdir(target);
    await writeFile(join(target, "chunk"), "leftovers");

    expect(beginCloneAttempt(target, "owner-b")).toBeUndefined();
    endCloneAttempt(target, "owner-b", false);
    await deletePartialCloneTarget(target, "owner-b");

    expect(existsSync(target)).toBe(false);
  });

  // One view must not name another view's clone.
  it("keeps the same renderer owner from two views apart", async () => {
    const target = join(root, "scoped");
    const viewA = scopedCloneOwner(1, "owner");
    const viewB = scopedCloneOwner(2, "owner");

    expect(viewA).not.toBe(viewB);
    expect(beginCloneAttempt(target, viewA)).toBeUndefined();
    expect(beginCloneAttempt(target, viewB)).toMatch(/Another clone/);
    endCloneAttempt(target, viewA, false);
    await expect(deletePartialCloneTarget(target, viewB)).rejects.toThrow(
      "another clone owns this path"
    );
    await deletePartialCloneTarget(target, viewA);
  });
});
