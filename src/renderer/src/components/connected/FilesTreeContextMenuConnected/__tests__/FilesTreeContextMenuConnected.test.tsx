// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

// The context menu turns an absolute path from the tree's DOM attribute into
// the repo-relative path that statusFiles are keyed by and the SDK accepts.
// Getting that conversion wrong does not throw — it silently mis-gates Stage,
// Unstage and Revert, which is why it is pinned here.
//
// @vitest-environment jsdom

import {
  buildFileBrowserUrl,
  buildRevisionsUrl,
  buildSubmitFlowUrl,
} from "@renderer/utils/urlHelpers";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { push } from "redux-first-history";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  contextMenuIsNestedRepositoryAttributeName,
  FilesTreeContextMenuConnected,
} from "../FilesTreeContextMenuConnected";

import type * as IndexesSelectorModule from "@renderer/state/selectors/lastLoadedRepositoryStatusFileIndexesSelector";

const selectorValues: Record<string, unknown> = {};
const dispatchMock = vi.fn();

// Driven per-test; stands in for the right-clicked tree node.
let contextTarget = {
  fullPath: "",
  nodeType: "file",
  isNestedRepository: false,
};

// Inline selectors read a minimal state; tagged module selectors read selectorValues.
vi.mock("@renderer/state/hooks", () => ({
  useAppDispatch: () => dispatchMock,
  useAppSelector: (selector: { _key?: string } | ((s: unknown) => unknown)) =>
    typeof selector === "function" && !("_key" in selector)
      ? selector({
          router: { location: selectorValues.location },
          revisions: { isCommitting: selectorValues.isCommitting ?? false },
        })
      : selectorValues[(selector as { _key?: string })._key ?? ""],
}));

vi.mock("@renderer/state/selectors/lastLoadedRepositorySelector", () => {
  const tag = (key: string) => Object.assign(() => undefined, { _key: key });
  return {
    currentRepositoryIsScanInProgressSelector: tag("isScanInProgress"),
    lastLoadedRepositoryIdSelector: tag("repositoryId"),
    lastLoadedRepositoryIgnoredPathsSelector: tag("ignoredPaths"),
    lastLoadedRepositoryOutOfViewPathsSelector: tag("outOfViewPaths"),
    lastLoadedRepositoryRepositoryPathSelector: tag("repositoryPath"),
    lastLoadedRepositoryStatusFilesSelector: tag("statusFiles"),
  };
});

vi.mock(
  "@renderer/state/selectors/lastLoadedRepositoryStatusFileIndexesSelector",
  () => ({
    selectLastLoadedRepositoryStatusFileIndexes: Object.assign(
      () => undefined,
      { _key: "statusFileIndexes" }
    ),
  })
);

vi.mock("react-redux", () => ({
  useStore: () => ({
    getState: () => ({
      revisions: { isCommitting: selectorValues.isCommitting ?? false },
    }),
  }),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

// Render-prop shim: hands the component the one menu target under test instead
// of requiring a real right-click on a real tree node.
vi.mock("@renderer/components/AttributeContextMenu", () => ({
  AttributeContextMenu: ({
    children,
  }: {
    children: (args: {
      x: number;
      y: number;
      attributeValue: string;
      target: { getAttribute: (attr: string) => string | null };
      hide: () => void;
    }) => React.ReactNode;
  }) =>
    children({
      x: 0,
      y: 0,
      attributeValue: contextTarget.fullPath,
      // Attribute-aware, unlike the component's real nodeType-only shim this
      // replaced — isNestedRepository needs its own value, not nodeType's.
      target: {
        getAttribute: (attr: string) =>
          attr === contextMenuIsNestedRepositoryAttributeName
            ? contextTarget.isNestedRepository
              ? "true"
              : "false"
            : contextTarget.nodeType,
      },
      hide: vi.fn(),
    }),
}));

vi.mock("@renderer/state/actions/filesTreeAddToIgnore", () => ({
  filesTreeAddToIgnore: vi.fn((arg) => ({
    type: "filesTree/addToIgnore",
    arg,
  })),
}));

vi.mock("@renderer/state/actions/filesTreeOpenItem", () => ({
  filesTreeOpenItem: vi.fn((arg) => ({ type: "filesTree/openItem", arg })),
}));

vi.mock("@renderer/state/actions/filesTreeOpenItemWith", () => ({
  filesTreeOpenItemWith: vi.fn((arg) => ({
    type: "filesTree/openItemWith",
    arg,
  })),
}));

vi.mock("@renderer/state/actions/loreRepositoryScan", () => ({
  loreRepositoryScan: vi.fn((arg) => ({ type: "lore/repositoryScan", arg })),
}));

vi.mock("@renderer/state/actions/loreFileStage", () => ({
  loreFileStage: vi.fn((arg) => ({ type: "lore/fileStage", arg })),
}));

vi.mock("@renderer/state/actions/loreFileUnstage", () => ({
  loreFileUnstage: vi.fn((arg) => ({ type: "lore/fileUnstage", arg })),
}));

vi.mock("@renderer/state/actions/loreLoadRepository", () => ({
  loreLoadRepository: vi.fn((arg) => ({ type: "lore/loadRepository", arg })),
  openRepositoryOperation: () => "op-test",
}));

const makeStatusFile = (path: string, over: Record<string, unknown> = {}) =>
  ({
    path,
    size: 1,
    action: 2,
    type: 1,
    flagStaged: 0,
    flagConflict: 0,
    flagDirty: 1,
    fromPath: "",
    ...over,
  }) as never;

// The real index builder, not a copy of it: the selector module is mocked out
// for useAppSelector routing, and resultFunc is pure over these four inputs.
const { selectLastLoadedRepositoryStatusFileIndexes: realIndexesSelector } =
  await vi.importActual<typeof IndexesSelectorModule>(
    "@renderer/state/selectors/lastLoadedRepositoryStatusFileIndexesSelector"
  );

function makeIndexes(statusFiles: { path: string; flagStaged?: number }[]) {
  return realIndexesSelector.resultFunc(statusFiles as never, "repo-1", {}, {});
}

function setState(over: Record<string, unknown> = {}) {
  Object.keys(selectorValues).forEach((k) => delete selectorValues[k]);
  Object.assign(
    selectorValues,
    {
      repositoryPath: "/repo",
      repositoryId: "repo-1",
      ignoredPaths: [],
      outOfViewPaths: [],
      statusFiles: [makeStatusFile("src/a.txt", { flagStaged: 1 })],
      isScanInProgress: false,
    },
    over
  );
  if (!("statusFileIndexes" in over)) {
    selectorValues.statusFileIndexes = makeIndexes(
      (selectorValues.statusFiles as { path: string; flagStaged?: number }[]) ??
        []
    );
  }
}

const dispatchedArg = (type: string) =>
  dispatchMock.mock.calls.find(([action]) => action?.type === type)?.[0]?.arg;

const buttonFor = (label: string) =>
  screen.queryByText(label)?.closest("button") ?? null;

beforeEach(() => {
  dispatchMock.mockReset();
  // The handlers await .unwrap() on the dispatch result.
  dispatchMock.mockReturnValue({ unwrap: () => Promise.resolve() });
  contextTarget = { fullPath: "/repo/src/a.txt", nodeType: "file" };
  setState();
  setPlatform("win32");
});

function setPlatform(platform: string) {
  Object.assign(window, { electron: { process: { platform } } });
}

describe("FilesTreeContextMenuConnected — repo-relative path gating", () => {
  it.each([
    buildFileBrowserUrl("repo-1", "main"),
    buildSubmitFlowUrl("repo-1"),
    buildRevisionsUrl("repo-1"),
  ])("opens file history from %s including URL delimiters", (pathname) => {
    setState({ location: { pathname } });
    contextTarget.fullPath = "/repo/src/foo #1&2.txt";
    render(<FilesTreeContextMenuConnected />);
    fireEvent.click(buttonFor("filesTree.contextMenu.history")!);
    expect(dispatchMock).toHaveBeenCalledWith(
      push(buildRevisionsUrl("repo-1") + "?file=src%2Ffoo+%231%262.txt")
    );
  });
  it("does not offer file history for a directory", () => {
    setState({ location: { pathname: buildFileBrowserUrl("repo-1", "main") } });
    contextTarget.nodeType = "directory";
    render(<FilesTreeContextMenuConnected />);
    expect(buttonFor("filesTree.contextMenu.history")).toBeNull();
  });
  it("offers Unstage for a file the status list reports as staged", () => {
    render(<FilesTreeContextMenuConnected />);

    expect(buttonFor("unstage.changes")).not.toBeNull();
    expect(buttonFor("stage.changes")).toBeNull();
  });

  // The regression: chopping repositoryPath.length + 1 characters off the full
  // path is one short when the root carries a trailing slash, yielding
  // "rc/a.txt". Every status lookup then misses and the menu greys out.
  it("still resolves the path when the repository root has a trailing slash", () => {
    setState({ repositoryPath: "/repo/" });
    render(<FilesTreeContextMenuConnected />);

    expect(buttonFor("unstage.changes")).not.toBeNull();
    expect(buttonFor("revert.changes")?.disabled).toBe(false);
  });

  it("resolves Windows paths against a backslash repository root", () => {
    setState({ repositoryPath: "C:\\work\\repo" });
    contextTarget = {
      fullPath: "C:\\work\\repo\\src\\a.txt",
      nodeType: "file",
    };
    render(<FilesTreeContextMenuConnected />);

    expect(buttonFor("unstage.changes")).not.toBeNull();
  });

  it("resolves a backslash path against a forward-slash repository root", () => {
    setState({ repositoryPath: "C:/work/repo" });
    contextTarget = {
      fullPath: "C:\\work\\repo\\src\\a.txt",
      nodeType: "file",
    };
    render(<FilesTreeContextMenuConnected />);

    expect(buttonFor("unstage.changes")).not.toBeNull();
  });

  it("offers Stage, not Unstage, for a changed but unstaged file", () => {
    setState({ statusFiles: [makeStatusFile("src/a.txt")] });
    render(<FilesTreeContextMenuConnected />);

    expect(buttonFor("stage.changes")?.disabled).toBe(false);
    expect(buttonFor("unstage.changes")).toBeNull();
  });

  it("disables Stage and Revert for a file with no reported changes", () => {
    setState({ statusFiles: [makeStatusFile("src/other.txt")] });
    render(<FilesTreeContextMenuConnected />);

    expect(buttonFor("stage.changes")?.disabled).toBe(true);
    expect(buttonFor("revert.changes")?.disabled).toBe(true);
  });

  it("disables Revert for a conflicted file", () => {
    setState({
      statusFiles: [makeStatusFile("src/a.txt", { flagConflict: 1 })],
    });
    render(<FilesTreeContextMenuConnected />);

    expect(buttonFor("revert.changes")?.disabled).toBe(true);
  });

  it("passes the repo-relative path to Add to ignore", () => {
    render(<FilesTreeContextMenuConnected />);

    fireEvent.click(buttonFor("filesTree.contextMenu.addToIgnore")!);

    expect(dispatchMock).toHaveBeenCalledWith(
      expect.objectContaining({
        arg: expect.objectContaining({ relativePath: "src/a.txt" }),
      })
    );
  });

  it("hides Add to ignore for an already-ignored path", () => {
    setState({ ignoredPaths: ["src/a.txt"] });
    render(<FilesTreeContextMenuConnected />);

    expect(buttonFor("filesTree.contextMenu.addToIgnore")).toBeNull();
  });

  it("hides Add to ignore for an out-of-view path", () => {
    setState({ outOfViewPaths: ["src/a.txt"] });
    render(<FilesTreeContextMenuConnected />);

    expect(buttonFor("filesTree.contextMenu.addToIgnore")).toBeNull();
  });

  it("hides Add to ignore for a .loreignore file at the repo root", () => {
    contextTarget = { fullPath: "/repo/.loreignore", nodeType: "file" };
    render(<FilesTreeContextMenuConnected />);

    expect(buttonFor("filesTree.contextMenu.addToIgnore")).toBeNull();
  });

  it("hides Add to ignore for a nested .urcignore file", () => {
    contextTarget = {
      fullPath: "/repo/packages/lib/.urcignore",
      nodeType: "file",
    };
    render(<FilesTreeContextMenuConnected />);

    expect(buttonFor("filesTree.contextMenu.addToIgnore")).toBeNull();
  });

  it("hides Add to ignore for the .lore metadata folder", () => {
    contextTarget = { fullPath: "/repo/.lore", nodeType: "directory" };
    render(<FilesTreeContextMenuConnected />);

    expect(buttonFor("filesTree.contextMenu.addToIgnore")).toBeNull();
  });

  it("hides Add to ignore for the legacy .urc metadata folder", () => {
    contextTarget = { fullPath: "/repo/.urc", nodeType: "directory" };
    render(<FilesTreeContextMenuConnected />);

    expect(buttonFor("filesTree.contextMenu.addToIgnore")).toBeNull();
  });

  it("hides Add to ignore for a path inside the .lore metadata folder", () => {
    contextTarget = { fullPath: "/repo/.lore/config", nodeType: "file" };
    render(<FilesTreeContextMenuConnected />);

    expect(buttonFor("filesTree.contextMenu.addToIgnore")).toBeNull();
  });

  it("shows Add to ignore for a nested folder named .lore", () => {
    contextTarget = { fullPath: "/repo/packages/.lore", nodeType: "directory" };
    render(<FilesTreeContextMenuConnected />);

    expect(buttonFor("filesTree.contextMenu.addToIgnore")).not.toBeNull();
  });

  it("shows Scan folder only for a directory", () => {
    render(<FilesTreeContextMenuConnected />);
    expect(buttonFor("filesTree.contextMenu.scanFolder")).toBeNull();

    contextTarget = { fullPath: "/repo/src", nodeType: "directory" };
    render(<FilesTreeContextMenuConnected />);
    expect(buttonFor("filesTree.contextMenu.scanFolder")).not.toBeNull();
  });

  // Nothing outside the repository is addressable by the SDK, so the items
  // that would forward the path must not be clickable.
  it("disables the path-forwarding items for a path outside the repository", () => {
    contextTarget = { fullPath: "/repo-other/src/a.txt", nodeType: "file" };
    render(<FilesTreeContextMenuConnected />);

    expect(buttonFor("filesTree.contextMenu.addToIgnore")?.disabled).toBe(true);
    expect(buttonFor("stage.changes")?.disabled).toBe(true);
  });

  it("disables them when no repository is loaded", () => {
    setState({ repositoryPath: undefined });
    render(<FilesTreeContextMenuConnected />);

    expect(buttonFor("filesTree.contextMenu.addToIgnore")?.disabled).toBe(true);
    expect(
      buttonFor("filesTree.contextMenu.showInFolder.win32")?.disabled
    ).toBe(true);
    expect(buttonFor("filesTree.contextMenu.open")?.disabled).toBe(true);
  });
});

describe("FilesTreeContextMenuConnected — Open", () => {
  it.each(["file", "directory"])(
    "sends the repo-relative path for a %s",
    (nodeType) => {
      contextTarget = { fullPath: "/repo/src/a.txt", nodeType };
      render(<FilesTreeContextMenuConnected />);

      fireEvent.click(buttonFor("filesTree.contextMenu.open")!);

      expect(dispatchedArg("filesTree/openItem")).toEqual({
        relativePath: "src/a.txt",
      });
    }
  );
});

describe("FilesTreeContextMenuConnected — Open with", () => {
  it.each(["win32", "darwin"])("offers it for a file on %s", (platform) => {
    setPlatform(platform);
    render(<FilesTreeContextMenuConnected />);

    fireEvent.click(buttonFor("filesTree.contextMenu.openWith")!);

    expect(dispatchedArg("filesTree/openItemWith")).toEqual({
      relativePath: "src/a.txt",
    });
  });

  it("does not offer it for a directory", () => {
    contextTarget = { fullPath: "/repo/src", nodeType: "directory" };
    render(<FilesTreeContextMenuConnected />);

    expect(buttonFor("filesTree.contextMenu.openWith")).toBeNull();
  });

  it("does not offer it on Linux, which has no standard app picker", () => {
    setPlatform("linux");
    render(<FilesTreeContextMenuConnected />);

    expect(buttonFor("filesTree.contextMenu.openWith")).toBeNull();
  });
});

describe("FilesTreeContextMenuConnected — Open in file manager label", () => {
  it("falls back to the generic label without window.electron", () => {
    Object.assign(window, { electron: undefined });
    render(<FilesTreeContextMenuConnected />);

    expect(
      buttonFor("filesTree.contextMenu.showInFolder.other")
    ).not.toBeNull();
    expect(buttonFor("filesTree.contextMenu.openWith")).toBeNull();
  });

  it.each([
    ["win32", "filesTree.contextMenu.showInFolder.win32"],
    ["darwin", "filesTree.contextMenu.showInFolder.darwin"],
    ["linux", "filesTree.contextMenu.showInFolder.other"],
  ])("uses the %s wording", (platform, key) => {
    setPlatform(platform);
    render(<FilesTreeContextMenuConnected />);

    expect(buttonFor(key)).not.toBeNull();
  });
});

describe("FilesTreeContextMenuConnected — Show in folder", () => {
  const showRepositoryItemInFolder = vi.fn();

  beforeEach(() => {
    showRepositoryItemInFolder.mockReset();
    showRepositoryItemInFolder.mockResolvedValue(undefined);
    Object.assign(window, { api: { showRepositoryItemInFolder } });
  });

  it.each(["file", "directory"])(
    "sends the repo-relative path for a %s",
    (nodeType) => {
      contextTarget = { fullPath: "/repo/src/a.txt", nodeType };
      render(<FilesTreeContextMenuConnected />);

      fireEvent.click(buttonFor("filesTree.contextMenu.showInFolder.win32")!);

      expect(showRepositoryItemInFolder).toHaveBeenCalledExactlyOnceWith(
        "src/a.txt"
      );
    }
  );

  it("shows a warning banner when main refuses", async () => {
    showRepositoryItemInFolder.mockRejectedValue(new Error("refused"));
    render(<FilesTreeContextMenuConnected />);

    fireEvent.click(buttonFor("filesTree.contextMenu.showInFolder.win32")!);

    await waitFor(() =>
      expect(
        dispatchMock.mock.calls.some(
          ([action]) =>
            action?.payload?.message ===
            "filesTree.contextMenu.showInFolder.error"
        )
      ).toBe(true)
    );
  });
});

// Lore refuses every repository-scoped call (stage, scan, revert, ignore) on
// a path inside a repository it doesn't own, so the menu offers only Open as
// repository there instead of a set of actions that would silently no-op.
describe("FilesTreeContextMenuConnected — nested repository", () => {
  const nested = () => {
    contextTarget = {
      fullPath: "/repo/vendor/other-repo",
      nodeType: "directory",
      isNestedRepository: true,
    };
  };

  it("offers only Open as repository and Open in Explorer", () => {
    nested();
    render(<FilesTreeContextMenuConnected />);

    expect(buttonFor("filesTree.contextMenu.openAsRepository")).not.toBeNull();
    expect(
      buttonFor("filesTree.contextMenu.showInFolder.win32")
    ).not.toBeNull();
    expect(buttonFor("filesTree.contextMenu.open")).toBeNull();
    expect(buttonFor("filesTree.contextMenu.scanFolder")).toBeNull();
    expect(buttonFor("filesTree.contextMenu.addToIgnore")).toBeNull();
    expect(buttonFor("download")).toBeNull();
    expect(buttonFor("revert.changes")).toBeNull();
    expect(buttonFor("stage.changes")).toBeNull();
    expect(buttonFor("unstage.changes")).toBeNull();
  });

  it("does not offer Open as repository for an ordinary directory", () => {
    contextTarget = { fullPath: "/repo/src", nodeType: "directory" };
    render(<FilesTreeContextMenuConnected />);

    expect(buttonFor("filesTree.contextMenu.openAsRepository")).toBeNull();
  });

  it("loads the nested path as its own repository on click", async () => {
    nested();
    render(<FilesTreeContextMenuConnected />);

    fireEvent.click(buttonFor("filesTree.contextMenu.openAsRepository")!);

    await waitFor(() =>
      expect(dispatchedArg("lore/loadRepository")).toBeDefined()
    );
    expect(dispatchedArg("lore/loadRepository").path).toBe(
      "/repo/vendor/other-repo"
    );
  });
});

// fileStage accepts a directory path but only stages descendants already
// flagged dirty, so forwarding a folder path was a no-op for merely-modified
// files — and the scoped status refresh that follows came back empty, which is
// what surfaced as the "repository data maybe stale" banner.
describe("FilesTreeContextMenuConnected — folder staging expands to files", () => {
  const folder = () => {
    contextTarget = { fullPath: "/repo/src", nodeType: "directory" };
  };

  it("expands a folder to its changed descendants instead of sending the folder", async () => {
    setState({
      statusFiles: [
        makeStatusFile("src/a.txt"),
        makeStatusFile("src/b.txt"),
        makeStatusFile("other/c.txt"),
      ],
    });
    folder();
    render(<FilesTreeContextMenuConnected />);

    fireEvent.click(buttonFor("stage.changes")!);

    await waitFor(() => expect(dispatchedArg("lore/fileStage")).toBeDefined());
    expect(dispatchedArg("lore/fileStage").paths).toEqual([
      "/repo/src/a.txt",
      "/repo/src/b.txt",
    ]);
  });

  it("includes files in nested subfolders", async () => {
    setState({
      statusFiles: [
        makeStatusFile("src/a.txt"),
        makeStatusFile("src/deep/nested/d.txt"),
      ],
    });
    folder();
    render(<FilesTreeContextMenuConnected />);

    fireEvent.click(buttonFor("stage.changes")!);

    await waitFor(() => expect(dispatchedArg("lore/fileStage")).toBeDefined());
    expect(dispatchedArg("lore/fileStage").paths).toEqual([
      "/repo/src/a.txt",
      "/repo/src/deep/nested/d.txt",
    ]);
  });

  it("does not treat a sibling folder with a shared prefix as a descendant", async () => {
    setState({
      statusFiles: [
        makeStatusFile("src/a.txt"),
        makeStatusFile("srcgen/b.txt"),
      ],
    });
    folder();
    render(<FilesTreeContextMenuConnected />);

    fireEvent.click(buttonFor("stage.changes")!);

    await waitFor(() => expect(dispatchedArg("lore/fileStage")).toBeDefined());
    expect(dispatchedArg("lore/fileStage").paths).toEqual(["/repo/src/a.txt"]);
  });

  it("sends a single-element list for a file target", async () => {
    setState({ statusFiles: [makeStatusFile("src/a.txt")] });
    render(<FilesTreeContextMenuConnected />);

    fireEvent.click(buttonFor("stage.changes")!);

    await waitFor(() => expect(dispatchedArg("lore/fileStage")).toBeDefined());
    expect(dispatchedArg("lore/fileStage").paths).toEqual(["/repo/src/a.txt"]);
  });

  it("joins against a root stored with a trailing separator", async () => {
    setState({
      repositoryPath: "/repo/",
      statusFiles: [makeStatusFile("src/a.txt")],
    });
    folder();
    render(<FilesTreeContextMenuConnected />);

    fireEvent.click(buttonFor("stage.changes")!);

    await waitFor(() => expect(dispatchedArg("lore/fileStage")).toBeDefined());
    expect(dispatchedArg("lore/fileStage").paths).toEqual(["/repo/src/a.txt"]);
  });

  // A deleted directory arrives as a status entry of its own with no
  // descendants listed; forwarding its path keeps that case working.
  it("falls back to the folder path when the folder is itself the status entry", async () => {
    setState({ statusFiles: [makeStatusFile("src")] });
    folder();
    render(<FilesTreeContextMenuConnected />);

    fireEvent.click(buttonFor("stage.changes")!);

    await waitFor(() => expect(dispatchedArg("lore/fileStage")).toBeDefined());
    expect(dispatchedArg("lore/fileStage").paths).toEqual(["/repo/src"]);
  });

  it("offers Unstage for a staged standalone directory and forwards its path", async () => {
    setState({ statusFiles: [makeStatusFile("src", { flagStaged: 1 })] });
    folder();
    render(<FilesTreeContextMenuConnected />);

    expect(buttonFor("unstage.changes")).not.toBeNull();
    fireEvent.click(buttonFor("unstage.changes")!);

    await waitFor(() =>
      expect(dispatchedArg("lore/fileUnstage")).toBeDefined()
    );
    expect(dispatchedArg("lore/fileUnstage").paths).toEqual(["/repo/src"]);
  });

  // A deleted folder produces its own record *and* records for its deleted
  // children; the folder record stages separately, so both must be forwarded.
  it("forwards the directory's own entry alongside its descendants", async () => {
    setState({
      statusFiles: [makeStatusFile("src"), makeStatusFile("src/a.txt")],
    });
    folder();
    render(<FilesTreeContextMenuConnected />);

    fireEvent.click(buttonFor("stage.changes")!);

    await waitFor(() => expect(dispatchedArg("lore/fileStage")).toBeDefined());
    expect(dispatchedArg("lore/fileStage").paths).toEqual([
      "/repo/src",
      "/repo/src/a.txt",
    ]);
  });

  it("stages every changed descendant, staged or not", async () => {
    setState({
      statusFiles: [
        makeStatusFile("src/a.txt", { flagStaged: 1 }),
        makeStatusFile("src/b.txt"),
      ],
    });
    folder();
    render(<FilesTreeContextMenuConnected />);

    fireEvent.click(buttonFor("stage.changes")!);

    await waitFor(() => expect(dispatchedArg("lore/fileStage")).toBeDefined());
    expect(dispatchedArg("lore/fileStage").paths).toEqual([
      "/repo/src/a.txt",
      "/repo/src/b.txt",
    ]);
  });

  // Unstage is the one direction that filters: sending already-unstaged paths
  // would widen the batched optimistic update and the scoped refresh past what
  // actually changes. Indexes are set explicitly so the folder reads as staged
  // while a descendant is not, which is the only way to exercise the filter.
  it("unstages only the staged descendants", async () => {
    const statusFiles = [
      makeStatusFile("src/a.txt", { flagStaged: 1 }),
      makeStatusFile("src/b.txt"),
      makeStatusFile("src/c.txt", { flagStaged: 1 }),
    ];
    setState({
      statusFiles,
      statusFileIndexes: {
        ...makeIndexes(statusFiles as never),
        directoryStagingMap: { src: true },
      },
    });
    folder();
    render(<FilesTreeContextMenuConnected />);

    fireEvent.click(buttonFor("unstage.changes")!);

    await waitFor(() =>
      expect(dispatchedArg("lore/fileUnstage")).toBeDefined()
    );
    expect(dispatchedArg("lore/fileUnstage").paths).toEqual([
      "/repo/src/a.txt",
      "/repo/src/c.txt",
    ]);
  });

  // The ticket's own scenario: propagating "any descendant staged" up to the
  // folder left this offering Unstage only, so it could never be staged.
  it("offers Stage for a partially staged folder", () => {
    setState({
      statusFiles: [
        makeStatusFile("src/a.txt", { flagStaged: 1 }),
        makeStatusFile("src/b.txt"),
      ],
    });
    folder();
    render(<FilesTreeContextMenuConnected />);

    expect(buttonFor("stage.changes")).not.toBeNull();
    expect(buttonFor("stage.changes")?.disabled).toBe(false);
    expect(buttonFor("unstage.changes")).toBeNull();
  });

  it("offers Unstage only once every descendant is staged", () => {
    setState({
      statusFiles: [
        makeStatusFile("src/a.txt", { flagStaged: 1 }),
        makeStatusFile("src/b.txt", { flagStaged: 1 }),
      ],
    });
    folder();
    render(<FilesTreeContextMenuConnected />);

    expect(buttonFor("unstage.changes")).not.toBeNull();
    expect(buttonFor("stage.changes")).toBeNull();
  });
});

// revisionCommit commits whatever the SDK has staged, so a stage or unstage
// made mid-commit is silently dropped; the menu must not offer it.
describe("FilesTreeContextMenuConnected — commit lock", () => {
  it("disables Stage while a commit is running", () => {
    setState({
      statusFiles: [makeStatusFile("src/a.txt")],
      isCommitting: true,
    });
    render(<FilesTreeContextMenuConnected />);

    expect(buttonFor("stage.changes")?.disabled).toBe(true);
    fireEvent.click(buttonFor("stage.changes")!);
    expect(dispatchedArg("lore/fileStage")).toBeUndefined();
  });

  it("disables Unstage while a commit is running", () => {
    setState({ isCommitting: true });
    render(<FilesTreeContextMenuConnected />);

    expect(buttonFor("unstage.changes")?.disabled).toBe(true);
    fireEvent.click(buttonFor("unstage.changes")!);
    expect(dispatchedArg("lore/fileUnstage")).toBeUndefined();
  });

  it("leaves Stage and Unstage enabled when no commit is running", () => {
    setState({ isCommitting: false });
    render(<FilesTreeContextMenuConnected />);
    expect(buttonFor("unstage.changes")?.disabled).toBe(false);

    setState({
      statusFiles: [makeStatusFile("src/a.txt")],
      isCommitting: false,
    });
    render(<FilesTreeContextMenuConnected />);
    expect(buttonFor("stage.changes")?.disabled).toBe(false);
  });
});
