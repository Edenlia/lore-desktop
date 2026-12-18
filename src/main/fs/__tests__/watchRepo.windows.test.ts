// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { isAbsolute, join, relative, resolve, sep, win32 } from "path";

import { REPOSITORY_WATCH_DEBOUNCE_MS } from "@shared/fs";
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

import type * as fs from "fs";
import type * as path from "path";

type Listener = (event: string, fileName: string | null) => void;
interface FakeWatcher {
  path: string;
  recursive: boolean;
  listener: Listener;
  close: ReturnType<typeof vi.fn>;
  fail: (err: Error) => void;
}

const state = vi.hoisted(() => ({
  watchers: [] as FakeWatcher[],
  entries: [] as { name: string; isDirectory: () => boolean }[],
  missing: new Set<string>(),
  // Per-path entry state behind both lstat fakes: a directory on device 1 by
  // default, with ino 0 when unset, as on file systems that have no file IDs.
  inodes: Object.create(null) as Record<string, bigint>,
  devs: Object.create(null) as Record<string, bigint>,
  kinds: Object.create(null) as Record<string, "file" | "symlink">,
}));
const lstat = vi.hoisted(() => vi.fn());
const statAt = vi.hoisted(() => (path: string) => {
  const kind = state.kinds[path];
  return {
    isDirectory: () => kind === undefined,
    isFile: () => kind === "file",
    isSymbolicLink: () => kind === "symlink",
    mtimeMs: 0,
    size: 0,
    dev: state.devs[path] ?? 1n,
    ino: state.inodes[path] ?? 0n,
  };
});

vi.mock("fs", async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return {
    ...actual,
    readdirSync: () => state.entries,
    lstatSync: (path: string) => {
      if (state.missing.has(path)) throw new Error(`ENOENT: ${path}`);
      return statAt(path);
    },
    watch: (
      path: string,
      options: { recursive: boolean },
      listener: Listener
    ) => {
      if (state.missing.has(path)) throw new Error(`ENOENT: ${path}`);
      const errorHandlers: ((err: Error) => void)[] = [];
      const watcher = {
        path,
        recursive: options.recursive,
        listener,
        close: vi.fn(),
        fail: (err: Error) => errorHandlers.forEach((handler) => handler(err)),
      };
      state.watchers.push(watcher);
      return {
        on: (event: string, handler: (err: Error) => void) => {
          if (event === "error") errorHandlers.push(handler);
        },
        close: watcher.close,
      };
    },
    promises: { ...actual.promises, lstat },
  };
});
vi.mock("electron-log", () => ({
  default: { debug: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

const { MAX_MUTABLE_WATCH_ATTEMPTS, WATCH_RESTART_DELAY_MS, watchRepo } =
  await import("../watchRepo");

const REPO = resolve("/repo");
const dir = (name: string) => ({ name, isDirectory: () => true });
const file = (name: string) => ({ name, isDirectory: () => false });
const at = (path: string) => state.watchers.find((w) => w.path === path);
const openAt = (path: string) =>
  state.watchers.filter(
    (w) => w.path === path && w.close.mock.calls.length === 0
  );
const MUTABLE = join(REPO, ".lore", "mutable");
const folderStat = {
  isDirectory: () => true,
  isFile: () => false,
  isSymbolicLink: () => false,
  mtimeMs: 0,
  size: 0,
};
const originalPlatform = process.platform;

// Delivers a write to every open watcher that would see it: a recursive one on
// any ancestor, a shallow one only on the parent folder, as ReadDirectoryChangesW
// does without bWatchSubtree.
const writeAt = (event: string, repoRelative: string) => {
  const full = join(REPO, repoRelative);
  for (const w of state.watchers) {
    if (w.close.mock.calls.length > 0) continue;
    const name = relative(w.path, full);
    if (!name || name.startsWith("..") || isAbsolute(name)) continue;
    if (!w.recursive && name.includes(sep)) continue;
    w.listener(event, name);
  }
};

// The .lore writes the Lore CLI (0.12) makes for an outside commit: objects and
// branch state go below .lore/immutable and .lore/mutable/index/<xx>/, and every
// mutable write replaces .lore/mutable/epoch through epoch.new.
const nestedIndexWrites = () => {
  writeAt("rename", join(".lore", "immutable", "objects", "ab", "cdef"));
  writeAt("rename", join(".lore", "mutable", "index", "3f", "a1b2"));
  writeAt("change", join(".lore", "mutable", "index", "3f", "a1b2"));
};
const epochReplace = () => {
  writeAt("rename", join(".lore", "mutable", "epoch.new"));
  writeAt("change", join(".lore", "mutable", "epoch.new"));
  writeAt("rename", join(".lore", "mutable", "epoch"));
};

describe("watchRepo on Windows", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    state.watchers = [];
    state.entries = [dir(".lore"), dir("Content"), dir("Docs"), file("a.txt")];
    state.missing = new Set();
    state.inodes = Object.create(null);
    state.devs = Object.create(null);
    state.kinds = Object.create(null);
    lstat.mockReset();
    Object.defineProperty(process, "platform", { value: "win32" });
  });

  afterEach(() => {
    Object.defineProperty(process, "platform", { value: originalPlatform });
    vi.useRealTimers();
  });

  it("watches top-level folders recursively, never .lore", () => {
    const handle = watchRepo(REPO, [".lore"], vi.fn(), vi.fn(), vi.fn());

    expect(at(REPO)).toMatchObject({ recursive: false });
    expect(at(join(REPO, "Content"))).toMatchObject({ recursive: true });
    expect(at(join(REPO, "Docs"))).toMatchObject({ recursive: true });
    expect(at(join(REPO, "a.txt"))).toBeUndefined();
    const lore = state.watchers.filter((w) => w.path.includes(".lore"));
    expect(lore.map((w) => w.path)).toEqual([join(REPO, ".lore", "mutable")]);
    expect(lore.every((w) => !w.recursive)).toBe(true);
    handle.close();
  });

  it("attaches a recursive watcher to a new top-level folder and drops a removed one", async () => {
    const handle = watchRepo(REPO, [".lore"], vi.fn(), vi.fn(), vi.fn());

    lstat.mockResolvedValue({
      isDirectory: () => true,
      isFile: () => false,
      isSymbolicLink: () => false,
      mtimeMs: Date.now(),
      size: 0,
    });
    at(REPO)!.listener("rename", "Plugins");
    await vi.advanceTimersByTimeAsync(0);
    expect(at(join(REPO, "Plugins"))).toMatchObject({ recursive: true });

    lstat.mockRejectedValue(new Error("ENOENT"));
    const docs = at(join(REPO, "Docs"))!;
    at(REPO)!.listener("rename", "Docs");
    await vi.advanceTimersByTimeAsync(0);
    expect(docs.close).toHaveBeenCalled();
    handle.close();
  });

  it("reports names from a top-level watcher relative to the repository", async () => {
    const onChanges = vi.fn();
    lstat.mockResolvedValue({
      isDirectory: () => false,
      isFile: () => true,
      isSymbolicLink: () => false,
      mtimeMs: Date.now(),
      size: 1,
    });
    const handle = watchRepo(REPO, [".lore"], onChanges, vi.fn(), vi.fn());

    at(join(REPO, "Content"))!.listener("change", join("Maps", "a.umap"));
    await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS + 10);

    expect(onChanges).toHaveBeenCalledTimes(1);
    const { added, modified } = onChanges.mock.calls[0][0];
    expect([...added, ...modified]).toEqual([
      join(REPO, "Content", "Maps", "a.umap"),
    ]);
    handle.close();
  });

  it("signals a metadata change for .lore/mutable writes", async () => {
    const onMeta = vi.fn();
    const handle = watchRepo(REPO, [".lore"], vi.fn(), onMeta, vi.fn());

    at(join(REPO, ".lore", "mutable"))!.listener("change", "index");
    await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS + 10);

    expect(onMeta).toHaveBeenCalledTimes(1);
    handle.close();
  });

  it("does not see nested index writes, but detects the epoch an outside commit replaces", async () => {
    const onMeta = vi.fn();
    const onChanges = vi.fn();
    const handle = watchRepo(REPO, [".lore"], onChanges, onMeta, vi.fn());

    nestedIndexWrites();
    await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS + 10);
    expect(onMeta).not.toHaveBeenCalled();

    epochReplace();
    await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS + 10);
    expect(onMeta).toHaveBeenCalledTimes(1);
    expect(onMeta.mock.calls[0][1]).toMatchObject({ kinds: ["other"] });
    expect(onChanges).not.toHaveBeenCalled();
    handle.close();
  });

  // A switch rewrites no index entry the shallow watchers could see.
  it("detects an outside branch switch from its epoch replacement alone", async () => {
    const onMeta = vi.fn();
    const handle = watchRepo(REPO, [".lore"], vi.fn(), onMeta, vi.fn());

    epochReplace();
    await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS + 10);

    expect(onMeta).toHaveBeenCalledTimes(1);
    handle.close();
  });

  describe("a deleted and recreated metadata folder", () => {
    const deleteMetadata = async () => {
      lstat.mockRejectedValue(new Error("ENOENT"));
      state.missing.add(MUTABLE);
      at(REPO)!.listener("rename", ".lore");
      await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS + 10);
    };
    const recreateMetadata = async () => {
      lstat.mockResolvedValue(folderStat);
      at(REPO)!.listener("rename", ".lore");
      await vi.advanceTimersByTimeAsync(0);
    };

    it("reports an epoch replaced after the metadata and mutable folders come back", async () => {
      const onMeta = vi.fn();
      const handle = watchRepo(REPO, [".lore"], vi.fn(), onMeta, vi.fn());
      const original = at(MUTABLE)!;

      await deleteMetadata();
      expect(original.close).toHaveBeenCalled();
      await recreateMetadata();
      await vi.advanceTimersByTimeAsync(WATCH_RESTART_DELAY_MS);
      state.missing.delete(MUTABLE);
      await vi.advanceTimersByTimeAsync(WATCH_RESTART_DELAY_MS);
      expect(openAt(MUTABLE)).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS + 10);
      onMeta.mockClear();

      epochReplace();
      await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS + 10);

      expect(onMeta).toHaveBeenCalledTimes(1);
      expect(onMeta.mock.calls[0][1]).toMatchObject({ kinds: ["other"] });
      handle.close();
    });

    it("watches a mutable folder that is already there at once", async () => {
      const onMeta = vi.fn();
      const handle = watchRepo(REPO, [".lore"], vi.fn(), onMeta, vi.fn());

      await deleteMetadata();
      state.missing.delete(MUTABLE);
      await recreateMetadata();
      expect(openAt(MUTABLE)).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS + 10);
      onMeta.mockClear();

      epochReplace();
      await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS + 10);
      expect(onMeta).toHaveBeenCalledTimes(1);
      handle.close();
    });

    it("replaces a stale mutable watcher when the folder reappears", async () => {
      const handle = watchRepo(REPO, [".lore"], vi.fn(), vi.fn(), vi.fn());
      const original = at(MUTABLE)!;

      await recreateMetadata();

      expect(original.close).toHaveBeenCalled();
      expect(openAt(MUTABLE)).toHaveLength(1);
      expect(openAt(MUTABLE)[0]).not.toBe(original);
      handle.close();
    });

    it("reports a meta change when a late mutable watcher attaches", async () => {
      const onMeta = vi.fn();
      const handle = watchRepo(REPO, [".lore"], vi.fn(), onMeta, vi.fn());

      await deleteMetadata();
      await recreateMetadata();
      await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS + 10);
      onMeta.mockClear();
      state.missing.delete(MUTABLE);
      await vi.advanceTimersByTimeAsync(WATCH_RESTART_DELAY_MS);
      await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS + 10);

      expect(onMeta).toHaveBeenCalledTimes(1);
      handle.close();
    });

    it("stops retrying when the mutable folder never appears", async () => {
      const handle = watchRepo(REPO, [".lore"], vi.fn(), vi.fn(), vi.fn());

      await deleteMetadata();
      await recreateMetadata();
      await vi.advanceTimersByTimeAsync(
        WATCH_RESTART_DELAY_MS * (MAX_MUTABLE_WATCH_ATTEMPTS + 1)
      );
      state.missing.delete(MUTABLE);
      await vi.advanceTimersByTimeAsync(WATCH_RESTART_DELAY_MS * 5);

      expect(openAt(MUTABLE)).toHaveLength(0);
      handle.close();
    });

    it("stops retrying once closed", async () => {
      const handle = watchRepo(REPO, [".lore"], vi.fn(), vi.fn(), vi.fn());

      await deleteMetadata();
      await recreateMetadata();
      handle.close();
      state.missing.delete(MUTABLE);
      await vi.advanceTimersByTimeAsync(WATCH_RESTART_DELAY_MS * 2);

      expect(openAt(MUTABLE)).toHaveLength(0);
    });
  });

  it.each(["file", "symlink"] as const)(
    "closes the mutable watcher when the metadata folder is replaced by a %s",
    async (kind) => {
      const handle = watchRepo(REPO, [".lore"], vi.fn(), vi.fn(), vi.fn());
      const mutable = at(MUTABLE)!;
      state.kinds[join(REPO, ".lore")] = kind;
      lstat.mockImplementation(async (path: string) => statAt(path));

      at(REPO)!.listener("rename", ".lore");
      await vi.advanceTimersByTimeAsync(
        WATCH_RESTART_DELAY_MS * (MAX_MUTABLE_WATCH_ATTEMPTS + 1)
      );

      expect(mutable.close).toHaveBeenCalled();
      expect(openAt(MUTABLE)).toHaveLength(0);
      handle.close();
    }
  );

  it("re-watches the mutable folder after its watcher errors, leaving the others running", async () => {
    const onMeta = vi.fn();
    const handle = watchRepo(REPO, [".lore"], vi.fn(), onMeta, vi.fn());
    const original = at(MUTABLE)!;
    const content = at(join(REPO, "Content"))!;

    original.fail(new Error("EPERM"));
    await vi.advanceTimersByTimeAsync(WATCH_RESTART_DELAY_MS);
    await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS + 10);
    onMeta.mockClear();

    expect(original.close).toHaveBeenCalled();
    expect(content.close).not.toHaveBeenCalled();
    expect(openAt(MUTABLE)).toHaveLength(1);
    epochReplace();
    await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS + 10);
    expect(onMeta).toHaveBeenCalledTimes(1);
    handle.close();
  });

  it("rescans only the overflowed top-level folder when idle", async () => {
    const onOverflow = vi.fn();
    const handle = watchRepo(
      REPO,
      [".lore"],
      vi.fn(),
      vi.fn(),
      onOverflow,
      () => false
    );

    at(join(REPO, "Content"))!.listener("change", null);
    await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS + 10);

    expect(onOverflow).toHaveBeenCalledExactlyOnceWith(
      join(REPO, "Content"),
      true
    );
    handle.close();
  });

  it("treats an overflow during Desktop's own Lore writes as a metadata change", async () => {
    const onMeta = vi.fn();
    const onOverflow = vi.fn();
    const handle = watchRepo(
      REPO,
      [".lore"],
      vi.fn(),
      onMeta,
      onOverflow,
      () => true
    );

    at(REPO)!.listener("change", null);
    await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS + 10);

    expect(onOverflow).not.toHaveBeenCalled();
    expect(onMeta).toHaveBeenCalledTimes(1);
    handle.close();
  });

  it("rescans a tree folder that overflows during Desktop's own Lore writes", async () => {
    const onOverflow = vi.fn();
    const onMeta = vi.fn();
    const handle = watchRepo(
      REPO,
      [".lore"],
      vi.fn(),
      onMeta,
      onOverflow,
      () => true
    );

    at(join(REPO, "Content"))!.listener("change", null);
    await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS + 10);

    expect(onOverflow).toHaveBeenCalledExactlyOnceWith(
      join(REPO, "Content"),
      true
    );
    expect(onMeta).not.toHaveBeenCalled();
    handle.close();
  });

  it("treats a dropped-events overflow of a metadata watcher as a metadata change", async () => {
    const onMeta = vi.fn();
    const onOverflow = vi.fn();
    const handle = watchRepo(
      REPO,
      [".lore"],
      vi.fn(),
      onMeta,
      onOverflow,
      () => false
    );

    at(join(REPO, ".lore", "mutable"))!.listener("change", null);
    await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS + 10);

    expect(onOverflow).not.toHaveBeenCalled();
    expect(onMeta).toHaveBeenCalledTimes(1);
    handle.close();
  });

  it("widens a narrow overflow to cover paths already pending elsewhere", async () => {
    const onOverflow = vi.fn();
    const handle = watchRepo(
      REPO,
      [".lore"],
      vi.fn(),
      vi.fn(),
      onOverflow,
      () => false
    );

    at(join(REPO, "Docs"))!.listener("change", join("Guides", "a.md"));
    at(join(REPO, "Content"))!.listener("change", null);
    await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS + 10);

    expect(onOverflow).toHaveBeenCalledExactlyOnceWith(REPO, false);
    handle.close();
  });

  it("does not attach a watcher for an entry that appears after close", async () => {
    const handle = watchRepo(REPO, [".lore"], vi.fn(), vi.fn(), vi.fn());
    lstat.mockResolvedValue({ isDirectory: () => true });

    at(REPO)!.listener("rename", "Late");
    handle.close();
    await vi.advanceTimersByTimeAsync(0);

    expect(at(join(REPO, "Late"))).toBeUndefined();
  });

  it("keeps the event type from a top-level watcher, so only a folder that appeared is added", async () => {
    const onChanges = vi.fn();
    const handle = watchRepo(REPO, [".lore"], onChanges, vi.fn(), vi.fn());
    const now = Date.now();
    lstat.mockImplementation(async (path: string) => ({
      isDirectory: () => true,
      isFile: () => false,
      isSymbolicLink: () => false,
      mtimeMs: now,
      size: 0,
      birthtimeMs: path.endsWith("Existing") ? 1 : now,
      ctimeMs: now,
    }));

    writeAt("change", join("Content", "Existing"));
    writeAt("rename", join("Content", "Appeared"));
    await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS);

    expect(onChanges).toHaveBeenCalledTimes(1);
    expect(onChanges.mock.calls[0][0]).toEqual({
      added: [join(REPO, "Content", "Appeared")],
      modified: [],
      deleted: [],
    });
    handle.close();
  });

  describe("a removed top-level folder", () => {
    const CONTENT = join(REPO, "Content");
    const DOCS = join(REPO, "Docs");
    const longPath = (path: string) => `\\\\?\\${path}`;
    const fileStat = () => ({
      isDirectory: () => false,
      isFile: () => true,
      isSymbolicLink: () => false,
      mtimeMs: Date.now(),
      size: 1,
    });
    const gone = () => lstat.mockRejectedValue(new Error("ENOENT"));
    const flushed = () =>
      vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS + 10);

    it("reports its own long-path event as the folder and closes its watcher", async () => {
      const onChanges = vi.fn();
      const handle = watchRepo(REPO, [".lore"], onChanges, vi.fn(), vi.fn());
      const content = at(CONTENT)!;
      gone();

      content.listener("rename", longPath(CONTENT));
      await flushed();
      expect(onChanges).toHaveBeenCalledExactlyOnceWith({
        added: [],
        modified: [],
        deleted: [CONTENT],
      });
      expect(content.close).toHaveBeenCalled();

      content.listener("rename", longPath(CONTENT));
      content.listener("change", "a.txt");
      await flushed();
      expect(onChanges).toHaveBeenCalledTimes(1);
      handle.close();
    });

    it("reports a long-path name inside the folder by its own path and drops one outside the repository", async () => {
      const onChanges = vi.fn();
      const handle = watchRepo(REPO, [".lore"], onChanges, vi.fn(), vi.fn());
      lstat.mockImplementation(async () => fileStat());

      at(CONTENT)!.listener(
        "change",
        longPath(join(CONTENT, "Maps", "a.umap"))
      );
      await flushed();
      const { added, modified } = onChanges.mock.calls[0][0];
      expect([...added, ...modified]).toEqual([
        join(CONTENT, "Maps", "a.umap"),
      ]);

      at(CONTENT)!.listener("change", longPath(resolve("/elsewhere/a.txt")));
      await flushed();
      expect(onChanges).toHaveBeenCalledTimes(1);
      handle.close();
    });

    it("closes the watcher of a folder missing from the listing after a root overflow", () => {
      const handle = watchRepo(REPO, [".lore"], vi.fn(), vi.fn(), vi.fn());
      const content = at(CONTENT)!;
      const docs = at(DOCS)!;

      state.entries = [dir(".lore"), dir("Content"), file("a.txt")];
      at(REPO)!.listener("rename", null);

      expect(docs.close).toHaveBeenCalled();
      expect(content.close).not.toHaveBeenCalled();
      expect(openAt(CONTENT)).toEqual([content]);
      handle.close();
    });

    it("without a folder identity, replaces the watcher of a recreated folder on a root rename, not on a change", async () => {
      const handle = watchRepo(REPO, [".lore"], vi.fn(), vi.fn(), vi.fn());
      const content = at(CONTENT)!;
      const docs = at(DOCS)!;
      lstat.mockResolvedValue(folderStat);

      at(REPO)!.listener("rename", "Content");
      at(REPO)!.listener("change", "Docs");
      await vi.advanceTimersByTimeAsync(0);

      expect(content.close).toHaveBeenCalled();
      expect(openAt(CONTENT)).toHaveLength(1);
      expect(openAt(CONTENT)[0]).not.toBe(content);
      expect(docs.close).not.toHaveBeenCalled();
      expect(openAt(DOCS)).toEqual([docs]);
      handle.close();
    });

    it.each([
      ["file ID", () => (state.inodes[DOCS] = 3n)],
      ["device", () => (state.devs[DOCS] = 2n)],
    ])(
      "replaces a watcher on a root rename or change when the folder's %s changed, keeping an unchanged folder's",
      async (_, replaceDocs) => {
        state.inodes[CONTENT] = 1n;
        state.inodes[DOCS] = 2n;
        const handle = watchRepo(REPO, [".lore"], vi.fn(), vi.fn(), vi.fn());
        const content = at(CONTENT)!;
        const docs = at(DOCS)!;
        lstat.mockImplementation(async (path: string) => statAt(path));

        replaceDocs();
        at(REPO)!.listener("rename", "Content");
        at(REPO)!.listener("change", "Docs");
        await vi.advanceTimersByTimeAsync(0);

        expect(content.close).not.toHaveBeenCalled();
        expect(openAt(CONTENT)).toEqual([content]);
        expect(docs.close).toHaveBeenCalled();
        expect(openAt(DOCS)).toHaveLength(1);
        expect(openAt(DOCS)[0]).not.toBe(docs);
        handle.close();
      }
    );

    it("records the identity of a watcher re-attached after an error", async () => {
      state.inodes[CONTENT] = 1n;
      const handle = watchRepo(REPO, [".lore"], vi.fn(), vi.fn(), vi.fn());
      lstat.mockImplementation(async (path: string) => statAt(path));

      at(CONTENT)!.fail(new Error("EPERM"));
      await vi.advanceTimersByTimeAsync(WATCH_RESTART_DELAY_MS);
      expect(openAt(CONTENT)).toHaveLength(1);
      const retried = openAt(CONTENT)[0];

      state.inodes[CONTENT] = 2n;
      at(REPO)!.listener("change", "Content");
      await vi.advanceTimersByTimeAsync(0);
      expect(retried.close).toHaveBeenCalled();
      expect(openAt(CONTENT)).toHaveLength(1);
      expect(openAt(CONTENT)[0]).not.toBe(retried);
      handle.close();
    });

    it("keeps a listed folder's watcher on a root overflow when its identity cannot be read", () => {
      state.inodes[CONTENT] = 1n;
      const handle = watchRepo(REPO, [".lore"], vi.fn(), vi.fn(), vi.fn());
      const content = at(CONTENT)!;

      state.missing.add(CONTENT);
      at(REPO)!.listener("rename", null);

      expect(content.close).not.toHaveBeenCalled();
      expect(openAt(CONTENT)).toEqual([content]);
      handle.close();
    });

    it("replaces the watcher of a folder replaced under the same name during a root overflow", async () => {
      const onChanges = vi.fn();
      state.inodes[CONTENT] = 1n;
      state.inodes[DOCS] = 2n;
      const handle = watchRepo(REPO, [".lore"], onChanges, vi.fn(), vi.fn());
      const content = at(CONTENT)!;
      const docs = at(DOCS)!;

      state.inodes[CONTENT] = 3n;
      at(REPO)!.listener("rename", null);
      expect(content.close).toHaveBeenCalled();
      expect(openAt(CONTENT)).toHaveLength(1);
      const replacement = openAt(CONTENT)[0];
      expect(replacement).not.toBe(content);
      expect(openAt(DOCS)).toEqual([docs]);
      await flushed();

      lstat.mockImplementation(async () => fileStat());
      replacement.listener("rename", "a.txt");
      await flushed();
      expect(onChanges).toHaveBeenLastCalledWith({
        added: [join(CONTENT, "a.txt")],
        modified: [],
        deleted: [],
      });
      handle.close();
    });

    it("keeps a replacement watcher when the old watcher's check settles after it", async () => {
      const onChanges = vi.fn();
      state.inodes[CONTENT] = 1n;
      const handle = watchRepo(REPO, [".lore"], onChanges, vi.fn(), vi.fn());
      const content = at(CONTENT)!;
      let settleOldCheck: (err: Error) => void = () => undefined;
      lstat.mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            settleOldCheck = reject;
          })
      );
      lstat.mockImplementation(async (path: string) =>
        path === CONTENT ? statAt(path) : fileStat()
      );

      content.listener("rename", longPath(CONTENT));
      state.inodes[CONTENT] = 2n;
      at(REPO)!.listener("rename", null);
      const replacement = openAt(CONTENT)[0];
      expect(replacement).not.toBe(content);

      settleOldCheck(new Error("ENOENT"));
      await flushed();
      expect(replacement.close).not.toHaveBeenCalled();
      expect(openAt(CONTENT)).toEqual([replacement]);

      replacement.listener("rename", "a.txt");
      await flushed();
      expect(onChanges).toHaveBeenLastCalledWith({
        added: [join(CONTENT, "a.txt")],
        modified: [],
        deleted: [],
      });
      handle.close();
    });

    // Holds every lstat until the test settles it, counting how many overlap.
    const heldChecks = () => {
      const held: {
        path: string;
        resolve: (st: unknown) => void;
        reject: (err: Error) => void;
      }[] = [];
      let inFlight = 0;
      let maxInFlight = 0;
      lstat.mockImplementation(
        (path: string) =>
          new Promise((resolve, reject) => {
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            held.push({
              path,
              resolve: (st) => {
                inFlight -= 1;
                resolve(st);
              },
              reject: (err) => {
                inFlight -= 1;
                reject(err);
              },
            });
          })
      );
      return {
        held,
        maxInFlight: () => maxInFlight,
        // Settles from the disk as it is now until no check is left.
        drain: async () => {
          while (held.length > 0) {
            const next = held.shift()!;
            if (state.missing.has(next.path)) {
              next.reject(new Error("ENOENT"));
            } else next.resolve(statAt(next.path));
            await vi.advanceTimersByTimeAsync(0);
          }
        },
      };
    };
    const reportsChildWrite = async (
      onChanges: ReturnType<typeof vi.fn>,
      folder: string
    ) => {
      lstat.mockImplementation(async (path: string) =>
        path === folder ? statAt(path) : fileStat()
      );
      writeAt("rename", join(relative(REPO, folder), "a.txt"));
      await flushed();
      expect(onChanges).toHaveBeenLastCalledWith({
        added: [join(folder, "a.txt")],
        modified: [],
        deleted: [],
      });
    };

    it("attaches a recreated folder's watcher when the removal check settles first", async () => {
      const onChanges = vi.fn();
      state.inodes[CONTENT] = 1n;
      const handle = watchRepo(REPO, [".lore"], onChanges, vi.fn(), vi.fn());
      const content = at(CONTENT)!;
      const checks = heldChecks();

      at(REPO)!.listener("rename", "Content");
      state.inodes[CONTENT] = 2n;
      at(REPO)!.listener("rename", "Content");
      await vi.advanceTimersByTimeAsync(0);
      checks.held.shift()!.reject(new Error("ENOENT"));
      await vi.advanceTimersByTimeAsync(0);
      await checks.drain();

      expect(content.close).toHaveBeenCalled();
      expect(openAt(CONTENT)).toHaveLength(1);
      expect(openAt(CONTENT)[0]).not.toBe(content);
      await flushed();
      await reportsChildWrite(onChanges, CONTENT);
      handle.close();
    });

    it("keeps the new watcher when the removal check settles last", async () => {
      const onChanges = vi.fn();
      state.inodes[CONTENT] = 1n;
      const handle = watchRepo(REPO, [".lore"], onChanges, vi.fn(), vi.fn());
      const content = at(CONTENT)!;
      const checks = heldChecks();

      at(REPO)!.listener("rename", "Content");
      state.inodes[CONTENT] = 2n;
      at(REPO)!.listener("rename", "Content");
      await vi.advanceTimersByTimeAsync(0);
      const removal = checks.held.shift()!;
      await checks.drain();
      removal.reject(new Error("ENOENT"));
      await vi.advanceTimersByTimeAsync(0);
      await checks.drain();

      expect(content.close).toHaveBeenCalled();
      expect(openAt(CONTENT)).toHaveLength(1);
      expect(openAt(CONTENT)[0]).not.toBe(content);
      await flushed();
      await reportsChildWrite(onChanges, CONTENT);
      handle.close();
    });

    it("runs one check at a time for a folder and ends matching the disk", async () => {
      state.inodes[CONTENT] = 1n;
      const handle = watchRepo(REPO, [".lore"], vi.fn(), vi.fn(), vi.fn());
      const content = at(CONTENT)!;
      const checks = heldChecks();

      at(REPO)!.listener("rename", "Content");
      at(REPO)!.listener("change", "Content");
      content.listener("rename", longPath(CONTENT));
      at(REPO)!.listener("rename", "Content");
      await vi.advanceTimersByTimeAsync(0);
      expect(checks.held).toHaveLength(1);
      state.missing.add(CONTENT);
      await checks.drain();

      expect(checks.maxInFlight()).toBe(1);
      expect(content.close).toHaveBeenCalled();
      expect(openAt(CONTENT)).toHaveLength(0);
      handle.close();
    });

    it("follows a case-only rename with one watcher under the new spelling", async () => {
      const onChanges = vi.fn();
      const handle = watchRepo(REPO, [".lore"], onChanges, vi.fn(), vi.fn());
      const content = at(CONTENT)!;
      const renamed = join(REPO, "content");

      state.entries = [dir(".lore"), dir("content"), dir("Docs")];
      at(REPO)!.listener("rename", null);
      await flushed();

      expect(content.close).toHaveBeenCalled();
      expect(openAt(CONTENT)).toHaveLength(0);
      expect(openAt(renamed)).toHaveLength(1);
      onChanges.mockClear();
      await reportsChildWrite(onChanges, renamed);
      expect(onChanges).toHaveBeenCalledTimes(1);
      handle.close();
    });

    it("keeps one watcher when an error re-attach races a root event for the folder", async () => {
      const handle = watchRepo(REPO, [".lore"], vi.fn(), vi.fn(), vi.fn());
      const renamed = join(REPO, "content");
      lstat.mockImplementation(async (path: string) => statAt(path));

      at(CONTENT)!.fail(new Error("EPERM"));
      at(REPO)!.listener("rename", "content");
      await vi.advanceTimersByTimeAsync(0);
      expect([...openAt(CONTENT), ...openAt(renamed)]).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(WATCH_RESTART_DELAY_MS);
      await flushed();

      expect([...openAt(CONTENT), ...openAt(renamed)]).toHaveLength(1);
      expect(openAt(renamed)).toHaveLength(1);
      handle.close();
    });

    it("attaches under the latest spelling root events report while a check runs", async () => {
      const onChanges = vi.fn();
      const handle = watchRepo(REPO, [".lore"], onChanges, vi.fn(), vi.fn());
      const renamed = join(REPO, "content");
      const checks = heldChecks();

      at(REPO)!.listener("rename", "Content");
      at(REPO)!.listener("rename", "content");
      await vi.advanceTimersByTimeAsync(0);
      expect(checks.held).toHaveLength(1);
      await checks.drain();

      expect(openAt(CONTENT)).toHaveLength(0);
      expect(openAt(renamed)).toHaveLength(1);
      await flushed();
      onChanges.mockClear();
      await reportsChildWrite(onChanges, renamed);
      expect(onChanges).toHaveBeenCalledTimes(1);
      handle.close();
    });

    it("drops a check that settles after the watcher set restarted", async () => {
      state.inodes[CONTENT] = 1n;
      const handle = watchRepo(REPO, [".lore"], vi.fn(), vi.fn(), vi.fn());
      const checks = heldChecks();

      state.inodes[CONTENT] = 2n;
      at(REPO)!.listener("rename", "Content");
      await vi.advanceTimersByTimeAsync(0);
      const oldCheck = checks.held.shift()!;
      openAt(REPO)[0].fail(new Error("EPERM"));
      await vi.advanceTimersByTimeAsync(WATCH_RESTART_DELAY_MS);
      expect(openAt(CONTENT)).toHaveLength(1);
      const restarted = openAt(CONTENT)[0];
      const watcherCount = state.watchers.length;

      oldCheck.resolve({ ...statAt(CONTENT), ino: 3n });
      await vi.advanceTimersByTimeAsync(0);
      await checks.drain();
      expect(state.watchers).toHaveLength(watcherCount);
      expect(openAt(CONTENT)).toEqual([restarted]);

      const plugins = join(REPO, "Plugins");
      openAt(REPO)[0].listener("rename", "Plugins");
      await vi.advanceTimersByTimeAsync(0);
      await checks.drain();
      expect(openAt(plugins)).toHaveLength(1);
      expect(openAt(CONTENT)).toEqual([restarted]);
      handle.close();
    });

    it.each([
      ["kept", 1n],
      ["replaced without an identity", 0n],
    ])(
      "reads a folder once for one root event when its watcher is %s",
      async (_, ino) => {
        state.inodes[CONTENT] = ino;
        const handle = watchRepo(REPO, [".lore"], vi.fn(), vi.fn(), vi.fn());
        const content = at(CONTENT)!;
        lstat.mockImplementation(async (path: string) => statAt(path));

        at(REPO)!.listener("rename", "Content");
        await vi.advanceTimersByTimeAsync(0);

        expect(lstat.mock.calls.filter(([p]) => p === CONTENT)).toHaveLength(1);
        expect(openAt(CONTENT)).toHaveLength(1);
        expect(content.close.mock.calls.length > 0).toBe(ino === 0n);
        handle.close();
      }
    );

    it("keeps one watcher for a listing with two spellings of a folder", () => {
      const handle = watchRepo(REPO, [".lore"], vi.fn(), vi.fn(), vi.fn());
      const content = at(CONTENT)!;
      const watcherCount = state.watchers.length;

      state.entries = [dir(".lore"), dir("Content"), dir("content")];
      at(REPO)!.listener("rename", null);
      at(REPO)!.listener("rename", null);

      expect(state.watchers).toHaveLength(watcherCount);
      expect(openAt(CONTENT)).toEqual([content]);
      expect(openAt(join(REPO, "content"))).toHaveLength(0);
      handle.close();
    });

    const rootRename = () => at(REPO)!.listener("rename", "Content");
    const ownLongPath = () =>
      at(CONTENT)!.listener("rename", longPath(CONTENT));
    it.each([
      ["file", "a root rename", rootRename],
      ["file", "its own long-path event", ownLongPath],
      ["symlink", "a root rename", rootRename],
      ["symlink", "its own long-path event", ownLongPath],
    ] as const)(
      "closes the watcher of a folder replaced by a %s on %s",
      async (kind, _, deliver) => {
        state.inodes[CONTENT] = 1n;
        const handle = watchRepo(REPO, [".lore"], vi.fn(), vi.fn(), vi.fn());
        const content = at(CONTENT)!;
        state.kinds[CONTENT] = kind;
        lstat.mockImplementation(async (path: string) => statAt(path));

        deliver();
        await flushed();
        await vi.advanceTimersByTimeAsync(WATCH_RESTART_DELAY_MS);

        expect(content.close).toHaveBeenCalled();
        expect(openAt(CONTENT)).toHaveLength(0);
        handle.close();
      }
    );

    it("without a folder identity, keeps a listed folder's watcher on a root overflow and replaces it on its own long-path event", async () => {
      const handle = watchRepo(REPO, [".lore"], vi.fn(), vi.fn(), vi.fn());
      const content = at(CONTENT)!;

      at(REPO)!.listener("rename", null);
      expect(openAt(CONTENT)).toEqual([content]);

      lstat.mockImplementation(async (path: string) => statAt(path));
      content.listener("rename", longPath(CONTENT));
      await vi.advanceTimersByTimeAsync(0);
      expect(content.close).toHaveBeenCalled();
      expect(openAt(CONTENT)).toHaveLength(1);
      expect(openAt(CONTENT)[0]).not.toBe(content);
      handle.close();
    });

    it("reports a vanished path once, and again after it comes back", async () => {
      const onChanges = vi.fn();
      const handle = watchRepo(REPO, [".lore"], onChanges, vi.fn(), vi.fn());
      const path = join(CONTENT, "gone.txt");
      gone();

      for (let i = 0; i < 3; i++) {
        at(CONTENT)!.listener("change", "gone.txt");
        await flushed();
      }
      expect(onChanges).toHaveBeenCalledExactlyOnceWith({
        added: [],
        modified: [],
        deleted: [path],
      });

      lstat.mockImplementation(async () => fileStat());
      at(CONTENT)!.listener("rename", "gone.txt");
      await flushed();
      expect(onChanges).toHaveBeenLastCalledWith({
        added: [path],
        modified: [],
        deleted: [],
      });
      gone();
      at(CONTENT)!.listener("rename", "gone.txt");
      await flushed();

      expect(onChanges).toHaveBeenCalledTimes(3);
      expect(onChanges).toHaveBeenLastCalledWith({
        added: [],
        modified: [],
        deleted: [path],
      });
      handle.close();
    });

    it("reports a child deleted again after its folder overflowed and was rescanned", async () => {
      const onChanges = vi.fn();
      const onOverflow = vi.fn();
      const handle = watchRepo(
        REPO,
        [".lore"],
        onChanges,
        vi.fn(),
        onOverflow,
        () => false
      );
      const child = join("Maps", "a.umap");
      gone();
      at(CONTENT)!.listener("rename", child);
      await flushed();
      at(CONTENT)!.listener("rename", child);
      await flushed();
      expect(onChanges).toHaveBeenCalledTimes(1);

      at(CONTENT)!.listener("change", null);
      await flushed();
      expect(onOverflow).toHaveBeenCalledExactlyOnceWith(CONTENT, true);
      at(CONTENT)!.listener("rename", child);
      await flushed();

      expect(onChanges).toHaveBeenCalledTimes(2);
      expect(onChanges).toHaveBeenLastCalledWith({
        added: [],
        modified: [],
        deleted: [join(CONTENT, child)],
      });
      handle.close();
    });

    it("reports a child deleted again after its top-level folder came back", async () => {
      const onChanges = vi.fn();
      const handle = watchRepo(REPO, [".lore"], onChanges, vi.fn(), vi.fn());
      const child = join(CONTENT, "Maps", "a.umap");
      gone();
      at(CONTENT)!.listener("rename", join("Maps", "a.umap"));
      at(REPO)!.listener("rename", "Content");
      await flushed();
      expect(openAt(CONTENT)).toHaveLength(0);

      lstat.mockImplementation(async (path: string) =>
        path === child ? fileStat() : folderStat
      );
      at(REPO)!.listener("rename", "Content");
      await flushed();
      gone();
      openAt(CONTENT)[0].listener("rename", join("Maps", "a.umap"));
      await flushed();

      expect(onChanges).toHaveBeenCalledTimes(3);
      expect(onChanges).toHaveBeenLastCalledWith({
        added: [],
        modified: [],
        deleted: [child],
      });
      handle.close();
    });

    it("reports a child deleted again after a file in its place became a folder", async () => {
      const onChanges = vi.fn();
      const handle = watchRepo(REPO, [".lore"], onChanges, vi.fn(), vi.fn());
      const maps = join(CONTENT, "Maps");
      const child = join(maps, "a.umap");
      gone();
      at(CONTENT)!.listener("rename", join("Maps", "a.umap"));
      await flushed();

      lstat.mockImplementation(async () => fileStat());
      at(CONTENT)!.listener("rename", "Maps");
      await flushed();
      lstat.mockImplementation(async () => folderStat);
      at(CONTENT)!.listener("rename", "Maps");
      await flushed();
      gone();
      at(CONTENT)!.listener("rename", join("Maps", "a.umap"));
      await flushed();

      expect(onChanges).toHaveBeenLastCalledWith({
        added: [],
        modified: [],
        deleted: [child],
      });
      handle.close();
    });

    it("reports a folder deleted again after it came back during an overflow from Desktop's own Lore writes", async () => {
      const onChanges = vi.fn();
      const handle = watchRepo(
        REPO,
        [".lore"],
        onChanges,
        vi.fn(),
        vi.fn(),
        () => true
      );
      gone();
      at(REPO)!.listener("rename", "Docs");
      await flushed();
      expect(openAt(DOCS)).toHaveLength(0);

      at(REPO)!.listener("rename", null);
      expect(openAt(DOCS)).toHaveLength(1);
      at(REPO)!.listener("rename", "Docs");
      await flushed();

      expect(onChanges).toHaveBeenCalledTimes(2);
      expect(onChanges).toHaveBeenLastCalledWith({
        added: [],
        modified: [],
        deleted: [DOCS],
      });
      handle.close();
    });

    it("reports a path deleted again after its dynamic exclude was lifted", async () => {
      const onChanges = vi.fn();
      const handle = watchRepo(REPO, [".lore"], onChanges, vi.fn(), vi.fn());
      gone();
      at(CONTENT)!.listener("rename", join("Build", "out.bin"));
      await flushed();

      handle.setExcludedPaths([join("Content", "Build")]);
      handle.setExcludedPaths([]);
      at(CONTENT)!.listener("rename", join("Build", "out.bin"));
      await flushed();

      expect(onChanges).toHaveBeenCalledTimes(2);
      expect(onChanges).toHaveBeenLastCalledWith({
        added: [],
        modified: [],
        deleted: [join(CONTENT, "Build", "out.bin")],
      });
      handle.close();
    });

    it("replaces its watcher when its own long-path event arrives after the folder came back", async () => {
      const onChanges = vi.fn();
      const handle = watchRepo(REPO, [".lore"], onChanges, vi.fn(), vi.fn());
      const content = at(CONTENT)!;
      lstat.mockImplementation(async (path: string) =>
        path === CONTENT ? folderStat : fileStat()
      );

      content.listener("rename", longPath(CONTENT));
      await vi.advanceTimersByTimeAsync(0);
      expect(content.close).toHaveBeenCalled();
      expect(openAt(CONTENT)).toHaveLength(1);
      const replacement = openAt(CONTENT)[0];
      expect(replacement).not.toBe(content);

      replacement.listener("rename", "a.txt");
      await flushed();
      expect(onChanges).toHaveBeenLastCalledWith({
        added: [join(CONTENT, "a.txt")],
        modified: [],
        deleted: [],
      });
      handle.close();
    });

    it("reports a long-path name in other casing at the watched folder's casing", async () => {
      const onChanges = vi.fn();
      const handle = watchRepo(REPO, [".lore"], onChanges, vi.fn(), vi.fn());
      lstat.mockImplementation(async () => fileStat());

      at(CONTENT)!.listener(
        "rename",
        longPath(join(REPO.toUpperCase(), "CONTENT", "a.txt"))
      );
      await flushed();

      expect(onChanges).toHaveBeenCalledExactlyOnceWith({
        added: [join(CONTENT, "a.txt")],
        modified: [],
        deleted: [],
      });
      handle.close();
    });

    it("ignores events and errors from a watcher after it was replaced", async () => {
      const onChanges = vi.fn();
      const onOverflow = vi.fn();
      const handle = watchRepo(
        REPO,
        [".lore"],
        onChanges,
        vi.fn(),
        onOverflow,
        () => false
      );
      const original = at(CONTENT)!;
      lstat.mockImplementation(async (path: string) =>
        path === CONTENT ? folderStat : fileStat()
      );
      at(REPO)!.listener("rename", "Content");
      await flushed();
      const replacement = openAt(CONTENT)[0];
      expect(replacement).not.toBe(original);
      const watcherCount = state.watchers.length;
      onChanges.mockClear();

      original.listener("rename", "a.txt");
      original.listener("rename", longPath(CONTENT));
      original.listener("rename", null);
      original.fail(new Error("EPERM"));
      await flushed();
      await vi.advanceTimersByTimeAsync(WATCH_RESTART_DELAY_MS);
      await flushed();

      expect(onChanges).not.toHaveBeenCalled();
      expect(onOverflow).not.toHaveBeenCalled();
      expect(replacement.close).not.toHaveBeenCalled();
      expect(state.watchers).toHaveLength(watcherCount);
      handle.close();
    });

    it("reports a vanished path once in single-watcher mode, and again after it comes back", async () => {
      Object.defineProperty(process, "platform", { value: "linux" });
      const onChanges = vi.fn();
      const handle = watchRepo(REPO, [".lore"], onChanges, vi.fn(), vi.fn());
      const root = at(REPO)!;
      const path = join(REPO, "gone.txt");
      gone();

      for (let i = 0; i < 3; i++) {
        root.listener("change", "gone.txt");
        await flushed();
      }
      expect(onChanges).toHaveBeenCalledExactlyOnceWith({
        added: [],
        modified: [],
        deleted: [path],
      });

      lstat.mockImplementation(async () => fileStat());
      root.listener("rename", "gone.txt");
      await flushed();
      gone();
      root.listener("rename", "gone.txt");
      root.listener("change", "gone.txt");
      await flushed();
      root.listener("change", "gone.txt");
      await flushed();

      expect(onChanges).toHaveBeenCalledTimes(3);
      expect(onChanges).toHaveBeenLastCalledWith({
        added: [],
        modified: [],
        deleted: [path],
      });
      handle.close();
    });
  });

  // Absolute Windows names need Windows path semantics, so this block loads
  // the watcher against path.win32.
  describe("absolute Windows names", () => {
    let watchRepoWin32: typeof watchRepo;
    const fileStat = () => ({
      isDirectory: () => false,
      isFile: () => true,
      isSymbolicLink: () => false,
      mtimeMs: Date.now(),
      size: 1,
    });

    beforeAll(async () => {
      vi.resetModules();
      vi.doMock("path", async () => {
        const actual = await vi.importActual<typeof path>("path");
        return { ...actual.win32, default: actual.win32 };
      });
      ({ watchRepo: watchRepoWin32 } = await import("../watchRepo"));
    });

    afterAll(() => {
      vi.doUnmock("path");
      vi.resetModules();
    });

    it.each([
      {
        form: "UNC long path",
        repo: "\\\\server\\share\\repo",
        inside: "\\\\?\\UNC\\server\\share\\repo\\Content\\a.txt",
        outside: "\\\\?\\UNC\\server\\share\\other\\a.txt",
      },
      {
        form: "drive path",
        repo: "D:\\repo",
        inside: "D:\\repo\\Content\\a.txt",
        outside: "D:\\other\\a.txt",
      },
    ])(
      "reports a $form inside the watched folder and drops one outside",
      async ({ repo, inside, outside }) => {
        const onChanges = vi.fn();
        const handle = watchRepoWin32(
          repo,
          [".lore"],
          onChanges,
          vi.fn(),
          vi.fn()
        );
        const content = at(win32.join(repo, "Content"))!;
        lstat.mockImplementation(async () => fileStat());

        content.listener("rename", inside);
        content.listener("rename", outside);
        await vi.advanceTimersByTimeAsync(REPOSITORY_WATCH_DEBOUNCE_MS + 10);

        expect(onChanges).toHaveBeenCalledExactlyOnceWith({
          added: [win32.join(repo, "Content", "a.txt")],
          modified: [],
          deleted: [],
        });
        handle.close();
      }
    );
  });

  it("keeps one recursive repository watcher off Windows", () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    const handle = watchRepo(REPO, [".lore"], vi.fn(), vi.fn(), vi.fn());

    expect(state.watchers).toHaveLength(1);
    expect(state.watchers[0]).toMatchObject({ path: REPO, recursive: true });
    handle.close();
  });

  it("closes every watcher", () => {
    const handle = watchRepo(REPO, [".lore"], vi.fn(), vi.fn(), vi.fn());
    handle.close();
    expect(state.watchers.every((w) => w.close.mock.calls.length > 0)).toBe(
      true
    );
  });
});
