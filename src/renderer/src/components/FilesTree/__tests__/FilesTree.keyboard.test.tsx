// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// @vitest-environment jsdom

import i18n from "@renderer/utils/i18n";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { useImperativeHandle, useState } from "react";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { FsNode } from "@shared/fs";

vi.mock("electron-log", () => {
  const fns = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { default: fns, ...fns };
});

const slot = vi.hoisted(() => ({ withInput: false }));
// Stands in for plugin row actions, which may hold a text input.
vi.mock("../../plugins/OverridableSlot", () => ({
  OverridableSlot: ({
    children,
    filePath,
  }: {
    children?: React.ReactNode;
    filePath: string;
  }) => (
    <>
      {children}
      {slot.withInput ? <input aria-label={`Note for ${filePath}`} /> : null}
    </>
  ),
}));

const virtualizer = vi.hoisted(() => ({
  window: 2,
  scrollToIndex: vi.fn(),
}));
// Mounts a `window`-row slice (plus keepMounted rows) that scrollToIndex
// moves, like a real Virtualizer with rows out of view.
vi.mock("virtua", () => ({
  Virtualizer: <T,>({
    data,
    children,
    ref,
    keepMounted = [],
  }: {
    data: ArrayLike<T>;
    children: (item: T, index: number) => React.ReactElement;
    ref?: React.Ref<{ scrollToIndex: (index: number) => void }>;
    keepMounted?: readonly number[];
  }) => {
    const [start, setStart] = useState(0);
    useImperativeHandle(ref, () => ({
      scrollToIndex: (index: number) => {
        virtualizer.scrollToIndex(index);
        setStart(Math.max(0, index - virtualizer.window + 1));
      },
    }));
    return (
      <>
        {Array.from(data, (item, index) =>
          (index >= start && index < start + virtualizer.window) ||
          keepMounted.includes(index)
            ? children(item, index)
            : null
        )}
      </>
    );
  },
}));

const { FilesTree } = await import("../FilesTree");

const file = (relativePath: string): FsNode => ({
  name: relativePath.split("/").pop() ?? relativePath,
  relativePath,
  fullPath: `/repo/${relativePath}`,
  type: "file",
});

const dir = (relativePath: string, children?: FsNode[]): FsNode => ({
  ...file(relativePath),
  type: "directory",
  children,
  isFetched: children !== undefined,
});

const tree = [
  dir("src", [dir("src/lib", [file("src/lib/a.ts")]), file("src/b.ts")]),
  file("readme.md"),
];

const onFileClick = vi.fn();
const onDirectoryClick = vi.fn();

const renderTree = (props: Partial<Parameters<typeof FilesTree>[0]> = {}) =>
  render(
    <I18nextProvider i18n={i18n}>
      <FilesTree
        tree={tree}
        onFileClick={onFileClick}
        onDirectoryClick={onDirectoryClick}
        {...props}
      />
    </I18nextProvider>
  );

const item = (name: string) => screen.getByRole("treeitem", { name });

const press = (key: string) =>
  fireEvent.keyDown(document.activeElement as HTMLElement, { key });

const focusItem = (name: string) => act(() => item(name).focus());

beforeEach(() => {
  slot.withInput = false;
  onFileClick.mockClear();
  onDirectoryClick.mockClear();
  virtualizer.scrollToIndex.mockClear();
});

describe("FilesTree — keyboard navigation", () => {
  it("exposes the rows as a tree with one Tab stop on the first item", () => {
    renderTree({ expandedByDefault: true });
    expect(screen.getByRole("tree", { name: "Files" })).toBeTruthy();
    const tabStops = screen
      .getAllByRole("treeitem")
      .filter((el) => el.tabIndex === 0);
    expect(tabStops).toEqual([item("src")]);
  });

  it("puts the Tab stop on the selected file", () => {
    renderTree({ expandedByDefault: true, selectedFilePath: "/src/b.ts" });
    expect(item("b.ts").tabIndex).toBe(0);
    expect(item("src").tabIndex).toBe(-1);
  });

  it("moves focus and the Tab stop with the up and down arrows", () => {
    renderTree({ expandedByDefault: true });
    focusItem("src");
    press("ArrowDown");
    expect(document.activeElement).toBe(item("lib"));
    press("ArrowDown");
    press("ArrowDown");
    expect(document.activeElement).toBe(item("b.ts"));
    expect(item("b.ts").tabIndex).toBe(0);
    expect(item("src").tabIndex).toBe(-1);
    press("ArrowUp");
    expect(document.activeElement).toBe(item("a.ts"));
  });

  it("jumps to the first and last items with Home and End", () => {
    renderTree({ expandedByDefault: true });
    focusItem("lib");
    press("End");
    expect(document.activeElement).toBe(item("readme.md"));
    press("Home");
    expect(document.activeElement).toBe(item("src"));
  });

  it("expands a closed folder with the right arrow, then enters it", () => {
    renderTree();
    focusItem("src");
    expect(item("src").getAttribute("aria-expanded")).toBe("false");
    press("ArrowRight");
    expect(item("src").getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(item("src"));
    press("ArrowRight");
    expect(document.activeElement).toBe(item("lib"));
  });

  it("asks for a listing when the right arrow opens an unfetched folder", () => {
    renderTree({ tree: [dir("pending")] });
    focusItem("pending");
    press("ArrowRight");
    expect(onDirectoryClick).toHaveBeenCalledWith(
      expect.objectContaining({ relativePath: "pending" }),
      true
    );
  });

  it("collapses an open folder with the left arrow, else moves to its parent", () => {
    renderTree({ expandedByDefault: true });
    focusItem("a.ts");
    press("ArrowLeft");
    expect(document.activeElement).toBe(item("lib"));
    press("ArrowLeft");
    expect(item("lib").getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("a.ts")).toBeNull();
    press("ArrowLeft");
    expect(document.activeElement).toBe(item("src"));
  });

  it("opens a file with Enter and toggles a folder with Space", () => {
    renderTree({ expandedByDefault: true });
    focusItem("b.ts");
    press("Enter");
    expect(onFileClick).toHaveBeenCalledWith(
      expect.objectContaining({ relativePath: "src/b.ts" })
    );
    focusItem("lib");
    press(" ");
    expect(item("lib").getAttribute("aria-expanded")).toBe("false");
  });

  it("leaves modified arrow keys to the app", () => {
    renderTree({ expandedByDefault: true });
    focusItem("src");
    const event = fireEvent.keyDown(item("src"), {
      key: "ArrowDown",
      metaKey: true,
    });
    expect(event).toBe(true);
    expect(document.activeElement).toBe(item("src"));
  });

  it("keeps rows out of Tab order and ignores keys while loading", () => {
    renderTree({ expandedByDefault: true, isLoading: true });
    expect(screen.getByRole("tree").hasAttribute("inert")).toBe(true);
    expect(
      screen.getAllByRole("treeitem").filter((el) => el.tabIndex === 0)
    ).toEqual([]);
    focusItem("b.ts");
    press("Enter");
    press("ArrowDown");
    press(" ");
    expect(onFileClick).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(item("b.ts"));
    expect(item("src").getAttribute("aria-expanded")).toBe("true");
  });

  it("names a row by its file name only", () => {
    renderTree({ expandedByDefault: true, selectable: true });
    expect(item("b.ts")).toBeTruthy();
  });

  it("keeps focus in the tree when the focused row is removed", async () => {
    const { rerender } = renderTree({ expandedByDefault: true });
    focusItem("a.ts");
    rerender(
      <I18nextProvider i18n={i18n}>
        <FilesTree
          tree={[dir("src", [dir("src/lib", []), file("src/b.ts")])]}
          onFileClick={onFileClick}
          expandedByDefault
        />
      </I18nextProvider>
    );
    await vi.waitFor(() => expect(document.activeElement).toBe(item("lib")));
  });

  it("leaves arrow keys to a text input inside the row", () => {
    slot.withInput = true;
    renderTree({ expandedByDefault: true });
    const input = screen.getByLabelText("Note for src/b.ts");
    act(() => input.focus());
    const event = fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(event).toBe(true);
    expect(document.activeElement).toBe(input);
  });

  it("leaves Enter and Space to a checkbox inside the row", () => {
    renderTree({ expandedByDefault: true, selectable: true });
    const checkbox = screen.getByLabelText("Select b.ts");
    act(() => checkbox.focus());
    fireEvent.keyDown(checkbox, { key: "Enter" });
    fireEvent.keyDown(checkbox, { key: " " });
    expect(onFileClick).not.toHaveBeenCalled();
  });

  it("reaches the show-more row and loads the next page with Enter", () => {
    const onShowMore = vi.fn();
    const big = [dir("big", [file("big/a")])];
    const pagination = { big: { total: 3, loaded: 1, isLoadingMore: false } };
    const { rerender } = renderTree({
      tree: big,
      expandedByDefault: true,
      onShowMore,
      pagination,
    });
    focusItem("a");
    press("ArrowDown");
    const more = item("Show more (2 remaining)");
    expect(document.activeElement).toBe(more);
    expect(more.querySelector("button")?.tabIndex).toBe(-1);
    press("Enter");
    expect(onShowMore).toHaveBeenCalledWith("big");

    rerender(
      <I18nextProvider i18n={i18n}>
        <FilesTree
          tree={[dir("big", [file("big/a"), file("big/b"), file("big/c")])]}
          onFileClick={onFileClick}
          expandedByDefault
          onShowMore={onShowMore}
          pagination={{ big: { total: 3, loaded: 3, isLoadingMore: false } }}
        />
      </I18nextProvider>
    );
    expect(document.activeElement).toBe(item("b"));
  });

  it("moves focus to the first new row when a page loads but more remain", () => {
    const onShowMore = vi.fn();
    const renderPage = (
      children: FsNode[],
      progress: { total: number; loaded: number; isLoadingMore: boolean }
    ) => (
      <I18nextProvider i18n={i18n}>
        <FilesTree
          tree={[dir("big", children)]}
          onFileClick={onFileClick}
          expandedByDefault
          onShowMore={onShowMore}
          pagination={{ big: progress }}
        />
      </I18nextProvider>
    );
    const { rerender } = render(
      renderPage([file("big/a")], { total: 4, loaded: 1, isLoadingMore: false })
    );
    act(() => item("Show more (3 remaining)").focus());
    press("Enter");
    rerender(
      renderPage([file("big/a")], { total: 4, loaded: 1, isLoadingMore: true })
    );
    expect(document.activeElement).toBe(item("Show more (3 remaining)"));
    rerender(
      renderPage([file("big/a"), file("big/b"), file("big/c")], {
        total: 4,
        loaded: 3,
        isLoadingMore: false,
      })
    );
    expect(document.activeElement).toBe(item("b"));
  });

  it("finds the first new row even when rows above change while loading", () => {
    const onShowMore = vi.fn();
    const renderPage = (
      top: FsNode[],
      children: FsNode[],
      progress: { total: number; loaded: number; isLoadingMore: boolean }
    ) => (
      <I18nextProvider i18n={i18n}>
        <FilesTree
          tree={[...top, dir("big", children)]}
          onFileClick={onFileClick}
          expandedByDefault
          onShowMore={onShowMore}
          pagination={{ big: progress }}
        />
      </I18nextProvider>
    );
    const { rerender } = render(
      renderPage([], [file("big/a")], {
        total: 2,
        loaded: 1,
        isLoadingMore: false,
      })
    );
    act(() => item("Show more (1 remaining)").focus());
    press("Enter");
    rerender(
      renderPage([file("added.txt")], [file("big/a"), file("big/b")], {
        total: 2,
        loaded: 2,
        isLoadingMore: false,
      })
    );
    expect(document.activeElement).toBe(item("b"));
  });
});

describe("FilesTree — keyboard navigation when virtualised", () => {
  const originalResizeObserver = globalThis.ResizeObserver;
  beforeEach(() => {
    globalThis.ResizeObserver = class {
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    } as unknown as typeof ResizeObserver;
  });
  afterEach(() => {
    globalThis.ResizeObserver = originalResizeObserver;
  });

  it("scrolls an unmounted row into view before focusing it", async () => {
    renderTree({
      expandedByDefault: true,
      scrollElement: document.createElement("div"),
    });
    expect(screen.queryByText("readme.md")).toBeNull();
    focusItem("src");
    press("End");
    expect(virtualizer.scrollToIndex).toHaveBeenCalledWith(4);
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(item("readme.md"))
    );
  });

  it("keeps the Tab stop mounted while it is out of view", () => {
    renderTree({
      expandedByDefault: true,
      selectedFilePath: "/readme.md",
      scrollElement: document.createElement("div"),
    });
    expect(screen.queryByText("a.ts")).toBeNull();
    expect(item("readme.md").tabIndex).toBe(0);
  });
});
