// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// The staged-directory load guard is module-scoped so it survives the unmount
// Suspense performs while the thrown promise is pending. That makes the key it
// compares load-bearing: too coarse and the tree renders against a bucket that
// was never populated.
//
// @vitest-environment jsdom

import { LoreFileAction, LoreNodeType } from "@lore-vcs/sdk/types/enums";
import { configureStore } from "@reduxjs/toolkit";
import { loreLoadRepository } from "@renderer/state/actions/loreLoadRepository";
import { selectStatusTree } from "@renderer/state/selectors/lastLoadedRepositoryChangesFileTreeSelector";
import alertBannersReducer from "@renderer/state/slices/alertBannersSlice";
import branchesReducer from "@renderer/state/slices/branchesSlice";
import filesTreeReducer, {
  resetFilesTree,
  setDirectoryListings,
} from "@renderer/state/slices/filesTreeSlice";
import repositoriesReducer from "@renderer/state/slices/repositoriesSlice";
import revisionsReducer from "@renderer/state/slices/revisionsSlice";
import submitFlowReducer from "@renderer/state/slices/submitFlowSlice";
import { render } from "@testing-library/react";
import { act } from "react";
import { Provider } from "react-redux";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { SliceRepository } from "@renderer/state/slices/repositoriesSlice";

vi.mock("../../../FilesTree", () => ({ FilesTree: () => null }));
vi.mock("../../FilesTreeContextMenuConnected", () => ({
  FilesTreeContextMenuConnected: () => null,
}));

const { SubmitFlowFilesTreeConnected, __resetSubmitFlowLoadGuardForTests } =
  await import("../SubmitFlowFilesTreeConnected");

const REPO_ID = "repo-load-guard";
const REPO_PATH = "/repos/load-guard";

// Directory listings are the observable side effect of the load, so counting
// them avoids mocking the thunk (the slice reads its .pending/.fulfilled).
const getRepositoryFs = vi.fn(() =>
  Promise.resolve({ entries: [], totalCount: 0 })
);

const makeFile = (path: string) =>
  ({
    path,
    size: 1,
    action: 2,
    type: 1,
    flagStaged: 0,
    flagMerged: 0,
    flagConflict: 0,
    flagConflictUnresolved: 0,
    flagConflictAutomerged: 0,
    flagConflictMine: 0,
    flagConflictTheirs: 0,
    flagDirty: 1,
    fromPath: "",
  }) as unknown as SliceRepository["statusFiles"][number];

const statusRead = (
  revision: string,
  revisionLocal: string,
  statusFiles: SliceRepository["statusFiles"] = [makeFile("src/a.ts")]
) =>
  loreLoadRepository.fulfilled(
    {
      id: REPO_ID,
      repositoryPath: REPO_PATH,
      repositoryName: "load-guard",
      statusRevision: {
        repository: REPO_ID,
        branch: "b1",
        branchName: "main",
        revision,
        revisionNumber: 1,
        revisionLocal,
        revisionLocalNumber: 1,
      },
      statusFiles,
      ignoredPaths: [],
      orgName: null,
      serverUrl: null,
    } as unknown as SliceRepository,
    "req",
    { path: REPO_PATH }
  );

const page = (entries: unknown[]) => ({ entries, totalCount: entries.length });

const dirNode = (relativePath: string) => ({
  name: relativePath.split("/").pop(),
  relativePath,
  fullPath: `${REPO_PATH}/${relativePath}`,
  type: "directory",
  children: [],
});
const fileNode = (relativePath: string) => ({
  name: relativePath.split("/").pop(),
  relativePath,
  fullPath: `${REPO_PATH}/${relativePath}`,
  type: "file",
});

const makeStore = () =>
  configureStore({
    reducer: {
      repositories: repositoriesReducer,
      revisions: revisionsReducer,
      filesTree: filesTreeReducer,
      submitFlow: submitFlowReducer,
      branches: branchesReducer,
      alertBanners: alertBannersReducer,
      router: () => ({ location: { pathname: "/" } }),
    },
    middleware: (getDefault) =>
      getDefault({ serializableCheck: false, immutableCheck: false }),
  });

function mount(store: ReturnType<typeof makeStore>) {
  return render(
    <Provider store={store}>
      <SubmitFlowFilesTreeConnected />
    </Provider>
  );
}

describe("SubmitFlowFilesTreeConnected staged-directory load guard", () => {
  beforeEach(() => {
    __resetSubmitFlowLoadGuardForTests();
    getRepositoryFs.mockClear();
    (window as unknown as { api: unknown }).api = { getRepositoryFs };
  });

  it("shows bulk additions including empty directories without loading all parents", async () => {
    const store = makeStore();
    const files = Array.from({ length: 2100 }, (_, i) => ({
      ...makeFile("__proto__/item" + i),
      action: LoreFileAction.ADD,
    }));
    files.push({
      ...makeFile("empty"),
      type: LoreNodeType.DIRECTORY,
      action: LoreFileAction.ADD,
    });
    store.dispatch(statusRead("rev", "rev", files));
    const view = mount(store);
    await act(async () => {});
    expect(getRepositoryFs).not.toHaveBeenCalled();
    const root = selectStatusTree(
      store.getState() as Parameters<typeof selectStatusTree>[0]
    );
    const dir = root?.find((node) => node.name === "__proto__");
    expect(dir?.children).toHaveLength(2100);
    expect(dir?.children?.[2].name).toBe("item2");
    expect(root?.find((node) => node.name === "empty")).toMatchObject({
      children: [],
      isFetched: true,
      status: { action: LoreFileAction.ADD },
    });
    view.unmount();
    store.dispatch(
      statusRead(
        "rev",
        "rev",
        files.map((file, i) => (i ? file : { ...file, flagConflict: true }))
      )
    );
    expect(
      selectStatusTree(
        store.getState() as Parameters<typeof selectStatusTree>[0]
      )
    ).toBeNull();
  });

  // Listings are stored under statusRevision.revisionLocal and the tree reads
  // the same bucket, so keying the guard on `revision` let a local commit or
  // sync advance revisionLocal while the key stayed matched — the load was
  // skipped and the tree rendered against an empty bucket.
  it("reloads when revisionLocal advances even though revision is unchanged", async () => {
    const store = makeStore();
    act(() => {
      store.dispatch(statusRead("rev-remote", "local-1"));
    });

    const first = mount(store);
    await act(async () => {});
    const afterFirstMount = getRepositoryFs.mock.calls.length;
    expect(afterFirstMount).toBeGreaterThan(0);
    first.unmount();

    act(() => {
      store.dispatch(statusRead("rev-remote", "local-2"));
    });

    mount(store);
    await act(async () => {});

    expect(getRepositoryFs.mock.calls.length).toBeGreaterThan(afterFirstMount);
  });

  // The guard exists so the unmount Suspense performs while the promise is
  // pending does not re-arm it and reload every directory again.
  it("does not reload when remounting on the same revisionLocal", async () => {
    const store = makeStore();
    act(() => {
      store.dispatch(statusRead("rev-remote", "local-1"));
    });

    const first = mount(store);
    await act(async () => {});
    const afterFirstMount = getRepositoryFs.mock.calls.length;
    first.unmount();

    mount(store);
    await act(async () => {});

    expect(getRepositoryFs.mock.calls.length).toBe(afterFirstMount);
  });

  // resetFilesTree() empties filesTree.list for every revision on a repo
  // switch. A round-trip A -> B -> A with no commit in between leaves
  // revisionLocal (and so the key) unchanged, so a key-only guard stayed
  // matched while the bucket it guarded was gone — the tree rendered empty
  // and never re-armed.
  it("reloads when the listings are wiped underneath a matching key", async () => {
    const store = makeStore();
    act(() => {
      store.dispatch(statusRead("rev-remote", "local-1"));
    });

    const first = mount(store);
    await act(async () => {});
    const afterFirstMount = getRepositoryFs.mock.calls.length;
    expect(store.getState().filesTree.list["local-1"]).toBeDefined();
    first.unmount();

    // What repoSwitchMiddleware dispatches on an activating switch.
    act(() => {
      store.dispatch(resetFilesTree());
    });
    expect(store.getState().filesTree.list["local-1"]).toBeUndefined();

    mount(store);
    await act(async () => {});

    expect(getRepositoryFs.mock.calls.length).toBeGreaterThan(afterFirstMount);
    expect(store.getState().filesTree.list["local-1"]).toBeDefined();
  });

  // A repository with no changed files lists nothing, so only the seeded empty
  // bucket distinguishes "loaded" from "wiped". Without it the presence check
  // above would re-suspend on every render.
  it("settles on a repository with no changed files", async () => {
    const store = makeStore();
    act(() => {
      store.dispatch(
        loreLoadRepository.fulfilled(
          {
            id: REPO_ID,
            repositoryPath: REPO_PATH,
            repositoryName: "load-guard",
            statusRevision: {
              repository: REPO_ID,
              branch: "b1",
              branchName: "main",
              revision: "rev-remote",
              revisionNumber: 1,
              revisionLocal: "clean-1",
              revisionLocalNumber: 1,
            },
            statusFiles: [],
            ignoredPaths: [],
            orgName: null,
            serverUrl: null,
          } as unknown as SliceRepository,
          "req",
          { path: REPO_PATH }
        )
      );
    });

    mount(store);
    await act(async () => {});
    await act(async () => {});

    expect(getRepositoryFs).not.toHaveBeenCalled();
    expect(store.getState().filesTree.list["clean-1"]).toEqual([]);
  });

  // A partial listing failure used to fulfil the thunk, which marked the
  // revision loaded and left the user staging against a tree silently missing
  // directories. It now retries once, then reports the gap.
  it("retries a partial listing failure once, then warns", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // Only /other fails: a total failure is a different path (the thunk
    // rejects rather than committing a gapped tree).
    getRepositoryFs.mockImplementation(((_level: unknown, path: unknown) =>
      path === "/other"
        ? Promise.reject(new Error("vanished"))
        : Promise.resolve({ entries: [], totalCount: 0 })) as never);

    const store = makeStore();
    act(() => {
      store.dispatch(
        statusRead("rev-remote", "partial-1", [
          makeFile("src/a.ts"),
          makeFile("other/b.ts"),
        ])
      );
    });

    mount(store);
    await act(async () => {});
    await act(async () => {});
    await act(async () => {});

    // Two attempts at the same key: the first failure is treated as a
    // vanished directory, the second as persistent.
    const attempts = getRepositoryFs.mock.calls.filter(
      (call) => call[1] === "/other"
    ).length;
    expect(attempts).toBe(2);

    const alerts = store.getState().alertBanners.alerts;
    expect(alerts).toHaveLength(1);
    expect(alerts[0].id).toContain("staged-directories-incomplete");
    expect(alerts[0].status).toBe("warning");
    // Resolved copy, not the key: t() returns the key itself when the lookup
    // misses, and the banner would render "submit.filesTree.incomplete" at the
    // user. The key is pluralised, so only _one/_other exist to match.
    expect(alerts[0].message).toBe(
      "1 folder could not be read — the list of changes may be incomplete"
    );

    warn.mockRestore();
  });

  // A total failure rejects, and rejection used to bypass the budget: the
  // guard re-armed on every render and the load looped without bound.
  it("stops after the budget when every listing fails, then reports", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    getRepositoryFs.mockImplementation((() =>
      Promise.reject(new Error("repo unloaded"))) as never);

    const store = makeStore();
    act(() => {
      store.dispatch(statusRead("rev-remote", "total-1"));
    });

    mount(store);
    for (let i = 0; i < 5; i++) await act(async () => {});

    // "/" and "/src", two attempts each.
    expect(getRepositoryFs).toHaveBeenCalledTimes(4);
    expect(store.getState().filesTree.list["total-1"]).toEqual([]);
    const alerts = store.getState().alertBanners.alerts;
    expect(alerts).toHaveLength(1);
    expect(alerts[0].message).toBe("Changes could not be loaded");

    error.mockRestore();
  });

  // The automatic budget is deliberately small, so the banner's link is the
  // only thing standing between a persistent failure and a tree that stays
  // gapped until revisionLocal moves. It must actually re-list.
  it("re-lists when the user clicks retry on the incomplete warning", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let otherFails = true;
    getRepositoryFs.mockImplementation(((_level: unknown, path: unknown) => {
      if (path === "/")
        return Promise.resolve(page([dirNode("src"), dirNode("other")]));
      if (path === "/src") return Promise.resolve(page([fileNode("src/a.ts")]));
      if (path === "/other")
        return otherFails
          ? Promise.reject(new Error("vanished"))
          : Promise.resolve(page([fileNode("other/b.ts")]));
      return Promise.resolve({ entries: [], totalCount: 0 });
    }) as never);

    const store = makeStore();
    act(() => {
      store.dispatch(
        statusRead("rev-remote", "retry-1", [
          makeFile("src/a.ts"),
          makeFile("other/b.ts"),
        ])
      );
    });

    mount(store);
    await act(async () => {});
    await act(async () => {});
    await act(async () => {});

    const banner = store.getState().alertBanners.alerts[0];
    expect(banner.link).toBeDefined();

    // /other comes back between the failed read and the retry.
    otherFails = false;

    const onClick = (
      banner.link as unknown as {
        props: { onClick: (e: { preventDefault: () => void }) => void };
      }
    ).props.onClick;

    await act(async () => {
      onClick({ preventDefault: () => {} });
    });
    await act(async () => {});

    expect(store.getState().alertBanners.alerts).toHaveLength(0);
    // Retry drops the bucket, root included; the nodes must be re-grafted
    // from "/" down, not just re-requested.
    const root = store.getState().filesTree.list["retry-1"];
    const childPaths = (dir: string) =>
      root
        ?.find((n) => n.relativePath === dir)
        ?.children?.map((n) => n.relativePath);
    expect(childPaths("src")).toEqual(["src/a.ts"]);
    expect(childPaths("other")).toEqual(["other/b.ts"]);

    warn.mockRestore();
  });

  it("clears the warning once a later load under a new key succeeds", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    getRepositoryFs.mockImplementation(((_level: unknown, path: unknown) =>
      path === "/other"
        ? Promise.reject(new Error("vanished"))
        : Promise.resolve({ entries: [], totalCount: 0 })) as never);

    const store = makeStore();
    act(() => {
      store.dispatch(
        statusRead("rev-remote", "stale-1", [
          makeFile("src/a.ts"),
          makeFile("other/b.ts"),
        ])
      );
    });

    mount(store);
    for (let i = 0; i < 3; i++) await act(async () => {});
    expect(store.getState().alertBanners.alerts).toHaveLength(1);

    getRepositoryFs.mockImplementation((() =>
      Promise.resolve({ entries: [], totalCount: 0 })) as never);
    act(() => {
      store.dispatch(statusRead("rev-remote", "stale-2"));
    });
    for (let i = 0; i < 3; i++) await act(async () => {});

    expect(store.getState().alertBanners.alerts).toHaveLength(0);

    warn.mockRestore();
  });

  const listingsByPath = (byPath: Record<string, unknown[]>) =>
    ((_level: unknown, path: unknown) =>
      Promise.resolve(page(byPath[path as string] ?? []))) as never;

  const listedPaths = () => getRepositoryFs.mock.calls.map((call) => call[1]);

  const childPathsOf = (
    store: ReturnType<typeof makeStore>,
    hashId: string,
    path: string
  ) => {
    let nodes = store.getState().filesTree.list[hashId];
    let node;
    for (const chunk of path.split("/")) {
      node = nodes?.find((n) => n.name === chunk);
      nodes = node?.children;
    }
    return node?.children?.map((n) => n.relativePath);
  };

  // The watcher squashes a new nested folder to its top and only re-lists the
  // root, so the folder lands unfetched while revisionLocal stays put. A
  // key-only guard skipped the reload and "Stage all" committed files the tree
  // never showed.
  it("lists a folder added between two mounts with the same revisionLocal", async () => {
    getRepositoryFs.mockImplementation(
      listingsByPath({
        "/": [dirNode("src")],
        "/src": [fileNode("src/a.ts")],
      })
    );
    const store = makeStore();
    act(() => {
      store.dispatch(statusRead("rev-remote", "added-1"));
    });

    const first = mount(store);
    await act(async () => {});
    first.unmount();
    getRepositoryFs.mockClear();

    getRepositoryFs.mockImplementation(
      listingsByPath({
        "/": [dirNode("src"), dirNode("a")],
        "/a": [dirNode("a/b")],
        "/a/b": [dirNode("a/b/c")],
        "/a/b/c": [fileNode("a/b/c/x.ts")],
      })
    );
    act(() => {
      store.dispatch(
        statusRead("rev-remote", "added-1", [
          makeFile("src/a.ts"),
          makeFile("a/b/c/x.ts"),
        ])
      );
      // What repositoryFsMiddleware lists for the squashed `a`.
      store.dispatch(
        setDirectoryListings({
          hashId: "added-1",
          listings: [{ path: "/", nodes: [dirNode("src"), dirNode("a")] }],
        } as never)
      );
    });

    mount(store);
    for (let i = 0; i < 3; i++) await act(async () => {});

    // Only the delta: already-listed directories are not re-read.
    expect(listedPaths()).toEqual(["/a", "/a/b", "/a/b/c"]);
    expect(childPathsOf(store, "added-1", "a/b/c")).toEqual(["a/b/c/x.ts"]);
  });

  // A -> B -> A wipes the bucket, then the File Browser re-lists only "/"
  // into it. The bucket exists again, but the changed folders are unlisted.
  it("re-lists changed folders when the bucket was refilled with only the root", async () => {
    getRepositoryFs.mockImplementation(
      listingsByPath({
        "/": [dirNode("src")],
        "/src": [fileNode("src/a.ts")],
      })
    );
    const store = makeStore();
    act(() => {
      store.dispatch(statusRead("rev-remote", "refill-1"));
    });

    const first = mount(store);
    await act(async () => {});
    first.unmount();
    getRepositoryFs.mockClear();

    act(() => {
      store.dispatch(resetFilesTree());
      store.dispatch(
        setDirectoryListings({
          hashId: "refill-1",
          listings: [{ path: "/", nodes: [dirNode("src")] }],
        } as never)
      );
    });

    mount(store);
    for (let i = 0; i < 3; i++) await act(async () => {});

    expect(listedPaths()).toEqual(["/src"]);
    expect(childPathsOf(store, "refill-1", "src")).toEqual(["src/a.ts"]);
  });
});
