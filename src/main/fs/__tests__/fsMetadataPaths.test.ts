// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "fs";
import os from "os";
import path from "path";

import { DEFAULT_LISTING_PAGE_SIZE, MAX_LISTING_PAGE_SIZE } from "@shared/fs";
import { ipcEvent } from "@shared/ipcEvents";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { initFsIPC, shutdownFsIPC } from "../fs";

import type { FsListing } from "@shared/fs";

const { downloadAsset, openPath, showItemInFolder, userData } = vi.hoisted(
  () => ({
    downloadAsset: vi.fn(),
    openPath: vi.fn(),
    showItemInFolder: vi.fn(),
    userData: { path: "" },
  })
);

// A real userData lets initFsIPC create the conflict backup folder, so the
// copy handler reaches its metadata check.
vi.mock("electron", () => ({
  app: { getPath: () => userData.path, on: vi.fn(), off: vi.fn() },
  shell: { openPath, showItemInFolder },
  BrowserWindow: { fromWebContents: () => null },
}));

const { openWithChosenApp } = vi.hoisted(() => ({
  openWithChosenApp: vi.fn(),
}));
vi.mock("../openWithChosenApp", () => ({ openWithChosenApp }));

vi.mock("../downloadAsset", () => ({ downloadAsset }));
vi.mock("../watchRepo", () => ({
  watchRepo: () => ({ close: vi.fn(), setExcludedPaths: vi.fn() }),
}));
vi.mock("../uasset/uassetPreview", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  shutdownUassetPreviewWorker: vi.fn(),
}));
vi.mock("electron-log", () => ({
  default: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>;

const repo = mkdtempSync(path.join(os.tmpdir(), "fs-metadata-"));
userData.path = mkdtempSync(path.join(os.tmpdir(), "fs-metadata-userdata-"));
mkdirSync(path.join(repo, ".lore"));
writeFileSync(path.join(repo, ".lore", "config"), "secret");
mkdirSync(path.join(repo, ".git"));
writeFileSync(path.join(repo, "readme.md"), "hello");
mkdirSync(path.join(repo, "a", "b"), { recursive: true });
writeFileSync(path.join(repo, "a", "b", "c.txt"), "deep");

const handlers: Record<string, Handler> = {};
const ipcMain = {
  handle: (channel: string, handler: Handler) => {
    handlers[channel] = handler;
  },
  removeHandler: (channel: string) => {
    delete handlers[channel];
  },
};

beforeAll(() => {
  initFsIPC(ipcMain as unknown as Electron.IpcMain, repo, () => []);
});
afterAll(() => {
  shutdownFsIPC();
  rmSync(repo, { recursive: true, force: true });
  rmSync(userData.path, { recursive: true, force: true });
});

const call = (channel: ipcEvent, ...args: unknown[]) =>
  handlers[channel]({}, ...args);

// ref 26435: Lore commands refused metadata paths; these handlers did not.
describe("generic file IPC and repository metadata", () => {
  it("still reads ordinary repository files", async () => {
    const result = (await call(ipcEvent.LOAD_REPOSITORY_FILE, "readme.md")) as {
      byteLength: number;
    };
    expect(result.byteLength).toBe(5);
  });

  it.each([".lore/config", ".LORE/config", ".git/config"])(
    "reads nothing from %s",
    async (relative) => {
      expect(await call(ipcEvent.LOAD_REPOSITORY_FILE, relative)).toEqual({
        content: "",
        byteLength: 0,
        isBinary: false,
      });
    }
  );

  it("refuses to write into metadata", async () => {
    await expect(
      call(ipcEvent.SAVE_REPOSITORY_FILE, ".lore/config", "pwned")
    ).rejects.toThrow("repository metadata");
    expect(readFileSync(path.join(repo, ".lore", "config"), "utf8")).toBe(
      "secret"
    );
  });

  it("refuses to save for a different repository than the loaded one", async () => {
    await expect(
      call(ipcEvent.SAVE_REPOSITORY_FILE, "notes.md", "x", "/other/repo")
    ).rejects.toThrow("Repository changed");
  });

  it("refuses to list a metadata folder", async () => {
    await expect(call(ipcEvent.GET_REPOSITORY_FS, 1, ".lore")).rejects.toThrow(
      "repository metadata"
    );
  });

  it("refuses to export metadata", async () => {
    await expect(
      call(ipcEvent.DOWNLOAD_REPOSITORY_ASSET, ".git")
    ).rejects.toThrow("repository metadata");
    expect(downloadAsset).not.toHaveBeenCalled();
  });

  it("reveals an ordinary repository entry in the file explorer", async () => {
    await call(ipcEvent.SHOW_REPOSITORY_ITEM_IN_FOLDER, "a/b");
    expect(showItemInFolder).toHaveBeenCalledWith(
      expect.stringMatching(/[\\/]a[\\/]b$/)
    );
  });

  it("refuses to reveal metadata or a path outside the repository", async () => {
    showItemInFolder.mockClear();
    await expect(
      call(ipcEvent.SHOW_REPOSITORY_ITEM_IN_FOLDER, ".lore")
    ).rejects.toThrow("repository metadata");
    await expect(
      call(ipcEvent.SHOW_REPOSITORY_ITEM_IN_FOLDER, "../outside")
    ).rejects.toThrow();
    expect(showItemInFolder).not.toHaveBeenCalled();
  });

  it("opens an ordinary repository file with the default app", async () => {
    openPath.mockResolvedValueOnce("");
    await call(ipcEvent.OPEN_REPOSITORY_ITEM, "readme.md");
    expect(openPath).toHaveBeenCalledWith(
      expect.stringMatching(/[\\/]readme\.md$/)
    );
  });

  it("rejects when the OS reports it could not open the file", async () => {
    openPath.mockResolvedValueOnce("No application");
    await expect(
      call(ipcEvent.OPEN_REPOSITORY_ITEM, "readme.md")
    ).rejects.toThrow("No application");
  });

  it("refuses to open metadata or a path outside the repository", async () => {
    openPath.mockClear();
    await expect(
      call(ipcEvent.OPEN_REPOSITORY_ITEM, ".lore/config")
    ).rejects.toThrow("repository metadata");
    await expect(
      call(ipcEvent.OPEN_REPOSITORY_ITEM, "../outside")
    ).rejects.toThrow();
    expect(openPath).not.toHaveBeenCalled();
  });

  it("offers Open with for an ordinary file", async () => {
    await call(ipcEvent.OPEN_REPOSITORY_ITEM_WITH, "readme.md");
    expect(openWithChosenApp).toHaveBeenCalledWith(
      expect.stringMatching(/[\\/]readme\.md$/),
      null
    );
  });

  it("refuses Open with for a folder, metadata, or a path outside", async () => {
    openWithChosenApp.mockClear();
    await expect(call(ipcEvent.OPEN_REPOSITORY_ITEM_WITH, "a")).rejects.toThrow(
      "only available for files"
    );
    await expect(
      call(ipcEvent.OPEN_REPOSITORY_ITEM_WITH, ".lore/config")
    ).rejects.toThrow("repository metadata");
    await expect(
      call(ipcEvent.OPEN_REPOSITORY_ITEM_WITH, "../outside")
    ).rejects.toThrow();
    expect(openWithChosenApp).not.toHaveBeenCalled();
  });

  it("refuses to copy metadata into the conflict backup folder", async () => {
    await expect(
      call(ipcEvent.COPY_REPO_FILE_TO_TEMP, ".lore/config")
    ).rejects.toThrow("repository metadata");
  });

  it("refuses to add metadata to the ignore file", async () => {
    await expect(
      call(ipcEvent.ADD_REPOSITORY_TO_IGNORE, ".lore", true)
    ).rejects.toThrow("repository metadata");
  });
});

describe("repository listing depth", () => {
  // Creating and removing thousands of entries can exceed five seconds on Windows under coverage.
  it("bounds a listing called without options or with a huge limit", async () => {
    const big = path.join(repo, "big");
    mkdirSync(big);
    for (let i = 0; i < MAX_LISTING_PAGE_SIZE + 10; i++) {
      writeFileSync(path.join(big, `f${i}`), "");
    }
    try {
      const plain = (await call(
        ipcEvent.GET_REPOSITORY_FS,
        0,
        "big"
      )) as FsListing;
      expect(plain.entries).toHaveLength(DEFAULT_LISTING_PAGE_SIZE);
      expect(plain.totalCount).toBe(MAX_LISTING_PAGE_SIZE + 10);

      const huge = (await call(ipcEvent.GET_REPOSITORY_FS, 0, "big", {
        offset: -5,
        limit: Number.MAX_SAFE_INTEGER,
      })) as FsListing;
      expect(huge.entries).toHaveLength(MAX_LISTING_PAGE_SIZE);
    } finally {
      rmSync(big, { recursive: true, force: true });
    }
  }, 20_000);

  it("lists one level below the folder however deep the request", async () => {
    const { entries: tree } = (await call(
      ipcEvent.GET_REPOSITORY_FS,
      50
    )) as FsListing;
    const a = tree.find((node) => node.name === "a");
    expect(a?.children?.map((node) => node.name)).toEqual(["b"]);
    expect(a?.children?.[0].children).toBeUndefined();
  });
});
