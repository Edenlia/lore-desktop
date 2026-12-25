// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { sliceTester } from "@renderer/utils/sliceTester";

import reducer, {
  initialState,
  invalidateFiles,
  pruneFilesTree,
  resetFilesTree,
  setDirectoryListings,
  setFilesTreeFilters,
} from "./filesTreeSlice";
import { filesTreeForceLoadFile } from "../actions/filesTreeForceLoadFile";
import { filesTreeListDirectory } from "../actions/filesTreeListDirectory";
import { filesTreeListTrackedChildren } from "../actions/filesTreeListTrackedChildren";
import {
  filesTreeLoadFile,
  filesTreeLoadFileContentRead,
} from "../actions/filesTreeLoadFile";

import type { RemoteTreeEntry } from "../actions/loreRevisionTreeListChildren";
import type { FsNode } from "@shared/fs";

const mockDir = (
  name: string,
  rel: string,
  children: FsNode[] = []
): FsNode => ({
  type: "directory",
  name,
  fullPath: `/base/${rel}`,
  relativePath: rel,
  children,
  isFetched: false,
});

const mockFile = (name: string, rel: string): FsNode => ({
  type: "file",
  name,
  fullPath: `/base/${rel}`,
  relativePath: rel,
});

describe("filesTreeSlice", () => {
  const test = sliceTester(reducer);
  const hashId = "hash-1";

  it("retains unchanged listing references and still applies real updates", () => {
    const listing = (name: string) =>
      setDirectoryListings({
        hashId,
        listings: [
          {
            path: "/",
            nodes: [
              {
                name: "a",
                relativePath: "a",
                type: "directory",
                fullPath: "/base/a",
              },
            ],
          },
          { path: "/a", nodes: [mockFile(name, "a/" + name)] },
        ],
      });
    const loaded = reducer(initialState, listing("file"));
    const again = reducer(loaded, listing("file"));
    expect(again.list).toBe(loaded.list);
    const changed = reducer(again, listing("other"));
    expect(changed.list[hashId][0].children?.[0].name).toBe("other");
  });

  it("setFilesTreeFilters updates state", () => {
    test(
      initialState,
      setFilesTreeFilters({ onlyModifiedFiles: true, showOutOfView: false }),
      {
        ...initialState,
        filters: { onlyModifiedFiles: true, showOutOfView: false },
      }
    );
  });

  it("setFilesTreeFilters updates showOutOfView independently", () => {
    test(
      initialState,
      setFilesTreeFilters({ onlyModifiedFiles: false, showOutOfView: true }),
      {
        ...initialState,
        filters: { onlyModifiedFiles: false, showOutOfView: true },
      }
    );
  });

  it("filesTreeListDirectory.fulfilled sets root listing when path is '/'", () => {
    const payload: FsNode[] = [
      mockDir("src", "src"),
      mockFile("readme.md", "readme.md"),
    ];

    const action = filesTreeListDirectory.fulfilled(
      { entries: payload, totalCount: payload.length },
      "req-1",
      {
        hashId,
        path: "/",
      }
    );

    test(initialState, action, {
      ...initialState,
      list: { [hashId]: payload },
    });
  });

  it("filesTreeListDirectory.fulfilled populates a nested directory (path normalization handled)", () => {
    const child1 = { child1: "test" } as unknown as FsNode;
    const child2 = { child2: "test" } as unknown as FsNode;
    const baseState = {
      ...initialState,
      list: {
        [hashId]: [
          mockDir("src", "src"),
          mockDir("components", "src/components"),
          mockFile("readme.md", "readme.md"),
        ],
      },
    };

    const nestedChildren: FsNode[] = [
      mockFile("index.ts", "src/index.ts"),
      mockDir("components", "src/components", [child1, child2]),
    ];

    const action = filesTreeListDirectory.fulfilled(
      { entries: nestedChildren, totalCount: nestedChildren.length },
      "req-2",
      // Verify normalization
      { hashId, path: "\\src\\" }
    );

    test(baseState, action, {
      ...initialState,
      list: {
        "hash-1": [
          {
            children: [
              {
                fullPath: "/base/src/index.ts",
                name: "index.ts",
                relativePath: "src/index.ts",
                type: "file",
              },
              {
                children: [
                  {
                    child1: "test",
                  } as unknown as FsNode,
                  {
                    child2: "test",
                  } as unknown as FsNode,
                ],
                fullPath: "/base/src/components",
                isFetched: false,
                name: "components",
                relativePath: "src/components",
                type: "directory",
              },
            ],
            fullPath: "/base/src",
            isFetched: true,
            name: "src",
            relativePath: "src",
            type: "directory",
          },
          {
            children: [],
            fullPath: "/base/src/components",
            isFetched: false,
            name: "components",
            relativePath: "src/components",
            type: "directory",
          },
          {
            fullPath: "/base/readme.md",
            name: "readme.md",
            relativePath: "readme.md",
            type: "file",
          },
        ],
      },
    });
  });

  describe("filesTreeListTrackedChildren.fulfilled", () => {
    const entries: RemoteTreeEntry[] = [
      { name: "art", nodeId: 7, type: "directory", size: 0 },
    ];

    it("caches the entries under the fetch's hashId and path", () => {
      const action = filesTreeListTrackedChildren.fulfilled(entries, "req-1", {
        hashId,
        repositoryPath: "/base",
        repository: "repo-1",
        revision: hashId,
        path: "",
        parentNodeId: 0,
      });

      test(initialState, action, {
        ...initialState,
        trackedChildren: { [hashId]: { "": entries } },
      });
    });

    it("keys a nested path separately from root under the same revision", () => {
      const rootAction = filesTreeListTrackedChildren.fulfilled(
        entries,
        "req-1",
        {
          hashId,
          repositoryPath: "/base",
          repository: "repo-1",
          revision: hashId,
          path: "",
          parentNodeId: 0,
        }
      );
      const nestedEntries: RemoteTreeEntry[] = [
        { name: "materials", nodeId: 11, type: "directory", size: 0 },
      ];
      const nestedAction = filesTreeListTrackedChildren.fulfilled(
        nestedEntries,
        "req-2",
        {
          hashId,
          repositoryPath: "/base",
          repository: "repo-1",
          revision: hashId,
          path: "weapons",
          parentNodeId: 7,
        }
      );

      const afterRoot = reducer(initialState, rootAction);
      const afterNested = reducer(afterRoot, nestedAction);

      expect(afterNested.trackedChildren[hashId]).toEqual({
        "": entries,
        weapons: nestedEntries,
      });
    });

    // path is repository-controlled; a plain object would resolve this
    // read back as the inherited Object.prototype.toString function.
    it("stores a path named like an inherited Object.prototype member as its own property", () => {
      const toStringEntries: RemoteTreeEntry[] = [
        { name: "inner.txt", nodeId: 1, type: "file", size: 1 },
      ];
      const action = filesTreeListTrackedChildren.fulfilled(
        toStringEntries,
        "req-1",
        {
          hashId,
          repositoryPath: "/base",
          repository: "repo-1",
          revision: hashId,
          path: "toString",
          parentNodeId: 7,
        }
      );

      const state = reducer(initialState, action);

      expect(
        Object.prototype.hasOwnProperty.call(
          state.trackedChildren[hashId],
          "toString"
        )
      ).toBe(true);
      expect(state.trackedChildren[hashId].toString).toEqual(toStringEntries);
    });
  });

  // The cache guard trusts only isLoaded entries; these transitions keep
  // placeholders and failed loads out.
  describe("isLoaded lifecycle", () => {
    const path = "/a.txt";
    const arg = { hashId, path, repositoryPath: "/repo/A" };
    const payload = {
      file: { content: new ArrayBuffer(0), byteLength: 0, isBinary: false },
      fileDiffData: null,
      metadata: null,
    };

    it("pending seeds a placeholder with isLoaded false", () => {
      const state = reducer(
        initialState,
        filesTreeLoadFile.pending("req-1", arg)
      );
      expect(state.files[hashId][path].isLoaded).toBe(false);
    });

    it("fulfilled marks the entry loaded", () => {
      let state = reducer(
        initialState,
        filesTreeLoadFile.pending("req-1", arg)
      );
      state = reducer(
        state,
        filesTreeLoadFile.fulfilled(payload, "req-1", arg)
      );
      expect(state.files[hashId][path].isLoaded).toBe(true);
    });

    it("rejected leaves the placeholder not loaded (never cached)", () => {
      let state = reducer(
        initialState,
        filesTreeLoadFile.pending("req-1", arg)
      );
      state = reducer(
        state,
        filesTreeLoadFile.rejected(new Error("load failed"), "req-1", arg)
      );
      expect(state.files[hashId][path].isLoaded).toBe(false);
      expect(state.files[hashId][path].isLoading).toBe(false);
    });
  });

  describe("filesTreeForceLoadFile.fulfilled", () => {
    const path = "/big.uasset";
    const arg = { hashId, path };

    it("replaces the gated entry's file with the fully-loaded content", () => {
      let state = reducer(
        initialState,
        filesTreeLoadFile.pending("req-1", {
          hashId,
          path,
          repositoryPath: "/repo/A",
        })
      );
      state = reducer(
        state,
        filesTreeLoadFile.fulfilled(
          {
            file: {
              content: new ArrayBuffer(0),
              byteLength: 999,
              isBinary: true,
              isTooLargeToPreview: true,
            },
            fileDiffData: null,
            metadata: null,
          },
          "req-1",
          { hashId, path, repositoryPath: "/repo/A" }
        )
      );

      const loaded = {
        content: new ArrayBuffer(8),
        byteLength: 8,
        isBinary: false,
      };
      state = reducer(
        state,
        filesTreeForceLoadFile.fulfilled(loaded, "req-2", arg)
      );

      expect(state.files[hashId][path].file).toBe(loaded);
      expect(state.files[hashId][path].isLoaded).toBe(true);
    });

    it("is a no-op when the entry isn't in the cache (e.g. the user navigated away)", () => {
      const loaded = {
        content: new ArrayBuffer(8),
        byteLength: 8,
        isBinary: false,
      };
      const state = reducer(
        initialState,
        filesTreeForceLoadFile.fulfilled(loaded, "req-2", arg)
      );
      expect(state.files[hashId]).toBeUndefined();
    });
  });

  describe("content shown before fileDiff", () => {
    const path = "/a.txt";
    const arg = { hashId, path, repositoryPath: "/repo/A" };
    const read = (byteLength: number) => ({
      content: new ArrayBuffer(byteLength),
      byteLength,
      isBinary: false,
    });
    const contentRead = (requestId: string, byteLength: number) =>
      filesTreeLoadFileContentRead({
        hashId,
        path,
        requestId,
        file: read(byteLength),
      });
    const payload = (byteLength: number) => ({
      file: read(byteLength),
      fileDiffData: { patch: "@@" } as never,
      metadata: null,
    });

    it("shows a first load's content while the diff is still loading", () => {
      let state = reducer(
        initialState,
        filesTreeLoadFile.pending("req-1", arg)
      );
      state = reducer(state, contentRead("req-1", 5));
      const entry = state.files[hashId][path];
      expect(entry.file.byteLength).toBe(5);
      expect(entry.isLoading).toBe(false);
      expect(entry.isDiffLoading).toBe(true);
      // Not cacheable until the diff lands.
      expect(entry.isLoaded).toBe(false);
    });

    it("clears the diff flag and stores the diff when the load completes", () => {
      let state = reducer(
        initialState,
        filesTreeLoadFile.pending("req-1", arg)
      );
      state = reducer(state, contentRead("req-1", 5));
      state = reducer(
        state,
        filesTreeLoadFile.fulfilled(payload(5), "req-1", arg)
      );
      const entry = state.files[hashId][path];
      expect(entry.isDiffLoading).toBe(false);
      expect(entry.isLoaded).toBe(true);
      expect(entry.fileDiffData).toEqual({ patch: "@@" });
    });

    it("clears the diff flag when the diff fails, keeping the content", () => {
      let state = reducer(
        initialState,
        filesTreeLoadFile.pending("req-1", arg)
      );
      state = reducer(state, contentRead("req-1", 5));
      state = reducer(
        state,
        filesTreeLoadFile.rejected(new Error("aborted"), "req-1", arg)
      );
      const entry = state.files[hashId][path];
      expect(entry.isDiffLoading).toBe(false);
      expect(entry.file.byteLength).toBe(5);
      expect(entry.isLoaded).toBe(false);
    });

    it("ignores content that arrives after the load was cancelled", () => {
      let state = reducer(
        initialState,
        filesTreeLoadFile.pending("req-1", arg)
      );
      state = reducer(
        state,
        filesTreeLoadFile.rejected(new Error("aborted"), "req-1", arg)
      );
      state = reducer(state, contentRead("req-1", 5));
      const entry = state.files[hashId][path];
      expect(entry.file.byteLength).toBe(0);
      expect(entry.isDiffLoading).toBe(false);
    });

    it("shows content early again when a cancelled file is reopened", () => {
      let state = reducer(
        initialState,
        filesTreeLoadFile.pending("req-1", arg)
      );
      state = reducer(
        state,
        filesTreeLoadFile.rejected(new Error("aborted"), "req-1", arg)
      );
      state = reducer(state, filesTreeLoadFile.pending("req-2", arg));
      expect(state.files[hashId][path].isLoading).toBe(true);
      state = reducer(state, contentRead("req-2", 5));
      const entry = state.files[hashId][path];
      expect(entry.file.byteLength).toBe(5);
      expect(entry.isDiffLoading).toBe(true);
    });

    it("ignores content from a superseded load", () => {
      let state = reducer(
        initialState,
        filesTreeLoadFile.pending("req-1", arg)
      );
      state = reducer(state, filesTreeLoadFile.pending("req-2", arg));
      state = reducer(state, contentRead("req-1", 5));
      expect(state.files[hashId][path].file.byteLength).toBe(0);
      expect(state.files[hashId][path].isDiffLoading).toBe(false);
    });

    it("keeps a loaded file's content and diff together during a re-read", () => {
      let state = reducer(
        initialState,
        filesTreeLoadFile.pending("req-1", arg)
      );
      state = reducer(
        state,
        filesTreeLoadFile.fulfilled(payload(5), "req-1", arg)
      );
      state = reducer(state, filesTreeLoadFile.pending("req-2", arg));
      state = reducer(state, contentRead("req-2", 9));
      const entry = state.files[hashId][path];
      expect(entry.file.byteLength).toBe(5);
      expect(entry.isDiffLoading).toBe(false);
    });
  });

  // Watcher reloads bypass inFlightContentPaths; the reducer must flag the
  // entry non-servable itself.
  describe("isReloading lifecycle", () => {
    const path = "/a.txt";
    const arg = { hashId, path, repositoryPath: "/repo/A" };
    const payload = {
      file: { content: new ArrayBuffer(4), byteLength: 4, isBinary: false },
      fileDiffData: null,
      metadata: null,
    };
    const cachedState = () => ({
      ...initialState,
      files: {
        [hashId]: {
          [path]: {
            file: {
              content: new ArrayBuffer(0),
              byteLength: 0,
              isBinary: false,
            },
            fileDiffData: null,
            metadata: null,
            isLoading: false,
            isLoaded: true,
            isReloading: false,
          },
        },
      },
    });

    it("pending on an existing loaded entry sets isReloading, keeps content", () => {
      const before = cachedState();
      const originalContent = before.files[hashId][path].file.content;
      const state = reducer(before, filesTreeLoadFile.pending("req-1", arg));
      expect(state.files[hashId][path].isReloading).toBe(true);
      expect(state.files[hashId][path].isLoaded).toBe(true);
      expect(state.files[hashId][path].file.content).toBe(originalContent);
    });

    it("pending on a first load does not set isReloading", () => {
      const state = reducer(
        initialState,
        filesTreeLoadFile.pending("req-1", arg)
      );
      expect(state.files[hashId][path].isReloading).toBe(false);
    });

    it("fulfilled clears isReloading and delivers new content", () => {
      let state = reducer(
        cachedState(),
        filesTreeLoadFile.pending("req-1", arg)
      );
      expect(state.files[hashId][path].isReloading).toBe(true);
      state = reducer(
        state,
        filesTreeLoadFile.fulfilled(payload, "req-1", arg)
      );
      expect(state.files[hashId][path].isReloading).toBe(false);
      expect(state.files[hashId][path].isLoaded).toBe(true);
      expect(state.files[hashId][path].file.byteLength).toBe(4);
    });

    it("rejected clears isReloading and re-flags the entry stale", () => {
      let state = reducer(
        cachedState(),
        filesTreeLoadFile.pending("req-1", arg)
      );
      expect(state.files[hashId][path].isReloading).toBe(true);
      // pending clears the stale flag
      expect(state.staleFiles[hashId]?.[path]).toBeUndefined();
      state = reducer(
        state,
        filesTreeLoadFile.rejected(new Error("read failed"), "req-1", arg)
      );
      expect(state.files[hashId][path].isReloading).toBe(false);
      // Re-flagged stale so the next navigation re-reads
      expect(state.staleFiles[hashId][path]).toBe(true);
      // Content preserved for display
      expect(state.files[hashId][path].isLoaded).toBe(true);
    });
  });

  // Overlapping loads can settle out of order; only the latest pending's
  // completion may write, or a slower older read would overwrite newer bytes.
  describe("superseded load completions", () => {
    const path = "/a.txt";
    const arg = { hashId, path, repositoryPath: "/repo/A" };
    const payloadOf = (byteLength: number) => ({
      file: {
        content: new ArrayBuffer(byteLength),
        byteLength,
        isBinary: false,
      },
      fileDiffData: null,
      metadata: null,
    });

    const twoPendingReloads = () => {
      let state = reducer(
        initialState,
        filesTreeLoadFile.pending("req-A", arg)
      );
      state = reducer(
        state,
        filesTreeLoadFile.fulfilled(payloadOf(1), "req-A", arg)
      );
      state = reducer(state, filesTreeLoadFile.pending("req-B", arg));
      state = reducer(state, filesTreeLoadFile.pending("req-C", arg));
      return state;
    };

    it("drops a superseded fulfilled that lands after the latest one", () => {
      let state = twoPendingReloads();
      state = reducer(
        state,
        filesTreeLoadFile.fulfilled(payloadOf(3), "req-C", arg)
      );
      state = reducer(
        state,
        filesTreeLoadFile.fulfilled(payloadOf(2), "req-B", arg)
      );
      expect(state.files[hashId][path].file.byteLength).toBe(3);
      expect(state.files[hashId][path].isReloading).toBe(false);
    });

    it("keeps isReloading while the latest load is still in flight", () => {
      let state = twoPendingReloads();
      state = reducer(
        state,
        filesTreeLoadFile.fulfilled(payloadOf(2), "req-B", arg)
      );
      expect(state.files[hashId][path].isReloading).toBe(true);
      expect(state.files[hashId][path].file.byteLength).toBe(1);
    });

    it("ignores a superseded rejection: no flag changes, no stale re-flag", () => {
      let state = twoPendingReloads();
      state = reducer(
        state,
        filesTreeLoadFile.rejected(new Error("aborted"), "req-B", arg)
      );
      expect(state.files[hashId][path].isReloading).toBe(true);
      expect(state.staleFiles[hashId]?.[path]).toBeUndefined();
    });

    it("still applies the latest load's rejection", () => {
      let state = twoPendingReloads();
      state = reducer(
        state,
        filesTreeLoadFile.rejected(new Error("read failed"), "req-C", arg)
      );
      expect(state.files[hashId][path].isReloading).toBe(false);
      expect(state.staleFiles[hashId][path]).toBe(true);
    });

    it("drops a first-load fulfilled superseded before any content landed", () => {
      let state = reducer(
        initialState,
        filesTreeLoadFile.pending("req-A", arg)
      );
      state = reducer(state, filesTreeLoadFile.pending("req-B", arg));
      state = reducer(
        state,
        filesTreeLoadFile.fulfilled(payloadOf(2), "req-B", arg)
      );
      state = reducer(
        state,
        filesTreeLoadFile.fulfilled(payloadOf(1), "req-A", arg)
      );
      expect(state.files[hashId][path].file.byteLength).toBe(2);
      expect(state.files[hashId][path].isLoaded).toBe(true);
    });
  });

  describe("invalidateFiles", () => {
    const loadedEntry = () => ({
      file: { content: new ArrayBuffer(0), byteLength: 0, isBinary: false },
      fileDiffData: null,
      metadata: null,
      isLoading: false,
      isLoaded: true,
      isReloading: false,
    });

    const baseState = () => ({
      ...initialState,
      files: {
        [hashId]: {
          "/a.txt": loadedEntry(),
          "/a.txt~mine": loadedEntry(),
          "/a.txt~theirs": loadedEntry(),
          "/a.txt~base": loadedEntry(),
          "/b.txt": loadedEntry(),
        },
      },
    });

    it("flags only the exact changed path", () => {
      const state = reducer(
        baseState(),
        invalidateFiles({ hashId, paths: ["/a.txt"] })
      );
      expect(state.staleFiles[hashId]).toEqual({ "/a.txt": true });
    });

    // Block-accept writes touch only the main file; variants are watched
    // independently and get their own fs events.
    it("does not stale conflict variants when the main file changes", () => {
      const state = reducer(
        baseState(),
        invalidateFiles({ hashId, paths: ["/a.txt"] })
      );
      expect(state.staleFiles[hashId]["/a.txt~mine"]).toBeUndefined();
      expect(state.staleFiles[hashId]["/a.txt~theirs"]).toBeUndefined();
      expect(state.staleFiles[hashId]["/a.txt~base"]).toBeUndefined();
    });

    it("flags a variant when the variant itself changes", () => {
      const state = reducer(
        baseState(),
        invalidateFiles({ hashId, paths: ["/a.txt~mine"] })
      );
      expect(state.staleFiles[hashId]).toEqual({ "/a.txt~mine": true });
    });

    // Keeping staleness out of `files` is what stops the conflict
    // diff+highlight selector recomputing on every watcher tick.
    it("leaves the files map untouched", () => {
      const before = baseState();
      const state = reducer(
        before,
        invalidateFiles({ hashId, paths: ["/a.txt"] })
      );
      expect(state.files).toBe(before.files);
    });

    it("ignores paths that are not cached, keeping the map bounded", () => {
      const state = reducer(
        baseState(),
        invalidateFiles({ hashId, paths: ["/never-loaded.txt"] })
      );
      expect(state.staleFiles[hashId]).toBeUndefined();
    });

    it("is a no-op for a hashId with no bucket", () => {
      expect(() =>
        reducer(
          initialState,
          invalidateFiles({ hashId: "missing", paths: ["/a.txt"] })
        )
      ).not.toThrow();
    });
  });

  describe("staleness across a reload", () => {
    const path = "/a.txt";
    const arg = { hashId, path, repositoryPath: "/repo/A" };
    const payload = {
      file: { content: new ArrayBuffer(0), byteLength: 0, isBinary: false },
      fileDiffData: null,
      metadata: null,
    };
    const cachedState = () => ({
      ...initialState,
      files: {
        [hashId]: {
          [path]: {
            ...payload,
            isLoading: false,
            isLoaded: true,
            isReloading: false,
          },
        },
      },
    });

    it("a completed reload clears the flag", () => {
      let state = reducer(
        cachedState(),
        invalidateFiles({ hashId, paths: [path] })
      );
      state = reducer(state, filesTreeLoadFile.pending("req-1", arg));
      state = reducer(
        state,
        filesTreeLoadFile.fulfilled(payload, "req-1", arg)
      );
      expect(state.staleFiles[hashId]?.[path]).toBeUndefined();
    });

    it("a change landing mid-load keeps the flag after it completes", () => {
      let state = reducer(
        cachedState(),
        filesTreeLoadFile.pending("req-1", arg)
      );
      // The bytes about to be stored are already out of date.
      state = reducer(state, invalidateFiles({ hashId, paths: [path] }));
      state = reducer(
        state,
        filesTreeLoadFile.fulfilled(payload, "req-1", arg)
      );
      expect(state.staleFiles[hashId][path]).toBe(true);
    });

    it("an aborted or failed reload re-flags the entry", () => {
      let state = reducer(
        cachedState(),
        invalidateFiles({ hashId, paths: [path] })
      );
      state = reducer(state, filesTreeLoadFile.pending("req-1", arg));
      state = reducer(
        state,
        filesTreeLoadFile.rejected(new Error("aborted"), "req-1", arg)
      );
      expect(state.staleFiles[hashId][path]).toBe(true);
    });

    // Quick navigation aborts first loads constantly; flagging those
    // placeholders would grow staleFiles with paths that were never cached.
    it("an aborted first load does not flag the placeholder", () => {
      let state = reducer(
        initialState,
        filesTreeLoadFile.pending("req-1", arg)
      );
      state = reducer(
        state,
        filesTreeLoadFile.rejected(new Error("aborted"), "req-1", arg)
      );
      expect(state.staleFiles[hashId]?.[path]).toBeUndefined();
    });
  });

  describe("pruneFilesTree", () => {
    it("drops files and flags of other revisions, keeps listings for expansion state", () => {
      const entry = {
        file: { content: new ArrayBuffer(0), byteLength: 0, isBinary: false },
        fileDiffData: null,
        metadata: null,
        isLoading: false,
        isLoaded: true,
        isReloading: false,
      };
      const state = reducer(
        {
          ...initialState,
          list: { "hash-old": [], [hashId]: [mockFile("a.txt", "a.txt")] },
          files: {
            "hash-old": { "/a.txt": entry },
            [hashId]: { "/a.txt": entry },
          },
          staleFiles: {
            "hash-old": { "/a.txt": true as const },
            [hashId]: { "/b.txt": true as const },
          },
          trackedChildren: {
            "hash-old": { "": [] },
            [hashId]: { "": [] },
          },
        },
        pruneFilesTree({ keepHashId: hashId })
      );
      expect(Object.keys(state.files)).toEqual([hashId]);
      expect(Object.keys(state.staleFiles)).toEqual([hashId]);
      // Listings survive — dropping them would collapse tree expansion.
      expect(Object.keys(state.list)).toEqual(["hash-old", hashId]);
      // Tracked-tree content is revision-pinned, same reasoning as listings.
      expect(Object.keys(state.trackedChildren)).toEqual(["hash-old", hashId]);
    });
  });

  describe("resetFilesTree", () => {
    it("clears tracked children along with the rest of the file browser's state", () => {
      const state = reducer(
        {
          ...initialState,
          trackedChildren: { [hashId]: { "": [] } },
        },
        resetFilesTree()
      );
      expect(state.trackedChildren).toEqual({});
      // Null-prototype: this bucket is keyed by whatever a remote response
      // reports as a revision hash, same reasoning as the per-path bucket
      // it holds.
      expect(Object.getPrototypeOf(state.trackedChildren)).toBeNull();
    });
  });

  it("starts with a null-prototype trackedChildren bucket", () => {
    expect(Object.getPrototypeOf(initialState.trackedChildren)).toBeNull();
  });

  // Companion to the "toString" path test above, one level up: the bucket
  // is keyed by hashId, not path, but the same inherited-member risk
  // applies if it were ever a plain object.
  it("stores a revision keyed like an inherited Object.prototype member as its own property", () => {
    const entries: RemoteTreeEntry[] = [
      { name: "a.txt", nodeId: 1, type: "file", size: 1 },
    ];
    const action = filesTreeListTrackedChildren.fulfilled(entries, "req-1", {
      hashId: "constructor",
      repositoryPath: "/base",
      repository: "repo-1",
      revision: "constructor",
      path: "",
      parentNodeId: 0,
    });

    const state = reducer(initialState, action);

    expect(
      Object.prototype.hasOwnProperty.call(state.trackedChildren, "constructor")
    ).toBe(true);
    expect(state.trackedChildren["constructor"][""]).toEqual(entries);
  });

  // Regression: switching repos while a file load is in flight dispatches
  // resetFilesTree (wiping state.files); the load then resolves and its
  // reducer must not throw on the now-undefined bucket.
  describe("repo-switch race: load resolves after resetFilesTree", () => {
    const path = "/cat.jpg";
    const arg = { hashId, path, repositoryPath: "/repo/A" };
    const payload = {
      file: { content: new ArrayBuffer(0), byteLength: 0, isBinary: false },
      fileDiffData: null,
      metadata: null,
    };

    it("loadFile.fulfilled drops the stale result without throwing", () => {
      let state = reducer(
        initialState,
        filesTreeLoadFile.pending("req-1", arg)
      );
      expect(state.files[hashId][path].isLoading).toBe(true);

      state = reducer(state, resetFilesTree());
      expect(state.files[hashId]).toBeUndefined();

      let next = state;
      expect(() => {
        next = reducer(
          state,
          filesTreeLoadFile.fulfilled(payload, "req-1", arg)
        );
      }).not.toThrow();
      // Stale result is dropped, not resurrected under the old repo's hashId.
      expect(next.files[hashId]).toBeUndefined();
    });

    it("loadFile.rejected is a no-op without throwing", () => {
      let state = reducer(
        initialState,
        filesTreeLoadFile.pending("req-2", arg)
      );
      state = reducer(state, resetFilesTree());

      expect(() =>
        reducer(
          state,
          filesTreeLoadFile.rejected(new Error("load failed"), "req-2", arg)
        )
      ).not.toThrow();
    });
  });

  describe("pagination", () => {
    const first = [mockFile("a", "big/a"), mockFile("b", "big/b")];
    const second = [mockFile("c", "big/c"), mockFile("b", "big/b")];
    const seeded = () => ({
      ...initialState,
      list: { [hashId]: [mockDir("big", "big")] },
    });
    const list = (entries: FsNode[], totalCount: number, offset?: number) =>
      filesTreeListDirectory.fulfilled({ entries, totalCount }, "req", {
        hashId,
        path: "/big",
        ...(offset === undefined ? {} : { offset }),
      });

    it("records progress for a truncated listing", () => {
      const state = reducer(seeded(), list(first, 5));
      expect(state.pagination[hashId].big).toEqual({
        total: 5,
        loaded: 2,
        isLoadingMore: false,
      });
    });

    it("appends the next page without duplicates and drops progress when complete", () => {
      let state = reducer(seeded(), list(first, 3));
      state = reducer(
        state,
        filesTreeListDirectory.pending("req", {
          hashId,
          path: "/big",
          offset: 2,
        })
      );
      expect(state.pagination[hashId].big.isLoadingMore).toBe(true);

      state = reducer(state, list(second, 3, 2));
      expect(state.list[hashId][0].children?.map((n) => n.name)).toEqual([
        "a",
        "b",
        "c",
      ]);
      expect(state.pagination[hashId]?.big).toBeUndefined();
    });

    it("clears the loading flag when the page request fails", () => {
      let state = reducer(seeded(), list(first, 5));
      const arg = { hashId, path: "/big", offset: 2 };
      state = reducer(state, filesTreeListDirectory.pending("req", arg));
      state = reducer(
        state,
        filesTreeListDirectory.rejected(new Error("x"), "req", arg)
      );
      expect(state.pagination[hashId].big.isLoadingMore).toBe(false);
    });

    it("replaces the listing on a refresh without an offset", () => {
      let state = reducer(seeded(), list(first, 5));
      state = reducer(state, list([first[0]], 1));
      expect(state.list[hashId][0].children).toHaveLength(1);
      expect(state.pagination[hashId]?.big).toBeUndefined();
    });

    it("preserves concurrently appended pages when a narrower refresh lands late", () => {
      let state = reducer(seeded(), list(first, 4));
      state = reducer(
        state,
        list([mockFile("c", "big/c"), mockFile("d", "big/d")], 4, 2)
      );
      expect(state.list[hashId][0].children?.map((n) => n.name)).toEqual([
        "a",
        "b",
        "c",
        "d",
      ]);

      // A refresh that started before page 2 landed fulfills with only page 1.
      state = reducer(state, list(first, 4));
      expect(state.list[hashId][0].children?.map((n) => n.name)).toEqual([
        "a",
        "b",
        "c",
        "d",
      ]);
      expect(state.pagination[hashId]?.big).toBeUndefined();
    });
  });
});
