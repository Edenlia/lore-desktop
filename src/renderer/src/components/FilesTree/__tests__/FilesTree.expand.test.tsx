// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// @vitest-environment jsdom

import i18n from "@renderer/utils/i18n";
import { fireEvent, render, screen } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { FsNode } from "@shared/fs";

vi.mock("electron-log", () => {
  const fns = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { default: fns, ...fns };
});

vi.mock("../../plugins/OverridableSlot", () => ({
  OverridableSlot: ({ children }: { children?: React.ReactNode }) => (
    <>{children}</>
  ),
}));

const virtualizer = vi.hoisted(() => ({ mounted: 0 }));
// jsdom has no layout, so the real Virtualizer would size every row at 0.
vi.mock("virtua", () => ({
  Virtualizer: <T,>({
    data,
    children,
  }: {
    data: ArrayLike<T>;
    children: (item: T, index: number) => React.ReactElement;
  }) => {
    virtualizer.mounted += 1;
    return <>{Array.from(data, children)}</>;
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

beforeEach(() => {
  onFileClick.mockClear();
  onDirectoryClick.mockClear();
  virtualizer.mounted = 0;
});

describe("FilesTree — expand state", () => {
  it("opens every fetched folder when expandedByDefault is set", () => {
    renderTree({ expandedByDefault: true });
    expect(screen.getByText("a.ts")).toBeTruthy();
    expect(screen.getByText("b.ts")).toBeTruthy();
  });

  it("starts collapsed without expandedByDefault", () => {
    renderTree();
    expect(screen.getByText("src")).toBeTruthy();
    expect(screen.queryByText("lib")).toBeNull();
  });

  it("opens the folders above the selected file", () => {
    renderTree({ selectedFilePath: "/src/lib/a.ts" });
    expect(screen.getByText("a.ts")).toBeTruthy();
  });

  it("closes and reopens a folder, reporting the close", () => {
    renderTree({ expandedByDefault: true });

    fireEvent.click(screen.getByText("src"));
    expect(screen.queryByText("b.ts")).toBeNull();
    expect(onDirectoryClick).toHaveBeenCalledWith(tree[0], false);

    fireEvent.click(screen.getByText("src"));
    expect(screen.getByText("b.ts")).toBeTruthy();
    // Already fetched, so reopening doesn't ask for a listing.
    expect(onDirectoryClick).toHaveBeenCalledTimes(1);
  });

  it("doesn't carry a closed folder over to another repository", () => {
    const { rerender } = renderTree({ expandedByDefault: true });
    fireEvent.click(screen.getByText("src"));
    expect(screen.queryByText("b.ts")).toBeNull();

    const otherRepo = [
      { ...dir("src", [file("src/b.ts")]), fullPath: "/other/src" },
    ];
    rerender(
      <I18nextProvider i18n={i18n}>
        <FilesTree
          tree={otherRepo}
          expandedByDefault
          onFileClick={onFileClick}
          onDirectoryClick={onDirectoryClick}
        />
      </I18nextProvider>
    );
    expect(screen.getByText("b.ts")).toBeTruthy();
  });

  it("asks for a listing when opening a folder that isn't fetched", () => {
    const later = dir("later");
    renderTree({ tree: [later] });
    fireEvent.click(screen.getByText("later"));
    expect(onDirectoryClick).toHaveBeenCalledWith(later, true);
  });

  it("keeps a closed subfolder closed when its parent is reopened", () => {
    renderTree({ expandedByDefault: true });
    fireEvent.click(screen.getByText("lib"));
    expect(screen.queryByText("a.ts")).toBeNull();

    fireEvent.click(screen.getByText("src"));
    fireEvent.click(screen.getByText("src"));
    expect(screen.getByText("lib")).toBeTruthy();
    expect(screen.queryByText("a.ts")).toBeNull();
  });

  it("indents rows by depth", () => {
    renderTree({ expandedByDefault: true });
    const rowOf = (name: string) =>
      screen.getByText(name).closest("[data-context-menu-target]");
    expect((rowOf("src") as HTMLElement).style.paddingLeft).toBe("0px");
    expect((rowOf("lib") as HTMLElement).style.paddingLeft).toBe("24px");
    expect((rowOf("a.ts") as HTMLElement).style.paddingLeft).toBe("48px");
  });
});

describe("FilesTree — virtualisation", () => {
  // jsdom has no ResizeObserver; the tree observes content above it.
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

  it("renders rows without a Virtualizer when there is no scroll element", () => {
    renderTree({ expandedByDefault: true });
    expect(virtualizer.mounted).toBe(0);
  });

  it("renders rows through the Virtualizer when given a scroll element", () => {
    const scrollElement = document.createElement("div");
    renderTree({ expandedByDefault: true, scrollElement });
    expect(virtualizer.mounted).toBeGreaterThan(0);
    expect(screen.getByText("a.ts")).toBeTruthy();
  });
});

describe("FilesTree — show more", () => {
  const big = [dir("big", [file("big/a"), file("big/b")])];

  it("renders the remaining count and requests the next page on click", () => {
    const onShowMore = vi.fn();
    renderTree({
      tree: big,
      expandedByDefault: true,
      onShowMore,
      pagination: { big: { total: 5, loaded: 2, isLoadingMore: false } },
    });

    fireEvent.click(screen.getByText("Show more (3 remaining)"));
    expect(onShowMore).toHaveBeenCalledWith("big");
  });

  it("disables the row while a page is loading", () => {
    const onShowMore = vi.fn();
    renderTree({
      tree: big,
      expandedByDefault: true,
      onShowMore,
      pagination: { big: { total: 5, loaded: 2, isLoadingMore: true } },
    });

    const button = screen
      .getByText("Show more (3 remaining)")
      .closest("button");
    expect(button?.disabled).toBe(true);
    fireEvent.click(button as HTMLElement);
    expect(onShowMore).not.toHaveBeenCalled();
  });

  it("shows no row for a fully loaded folder", () => {
    renderTree({
      tree: big,
      expandedByDefault: true,
      pagination: { big: { total: 2, loaded: 2, isLoadingMore: false } },
    });
    expect(screen.queryByText(/Show more/)).toBeNull();
  });
});
