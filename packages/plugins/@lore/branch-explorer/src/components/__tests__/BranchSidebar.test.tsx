// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { act, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import i18nInstance from "../../i18n";
import { BranchSidebar } from "../BranchSidebar";

import type { BranchInfo } from "../buildBranchTree";
import type * as Eds from "@epicgames/eds-react";

// Every row renders exactly one Text, so counting Text renders per label counts
// row renders — the only way to observe memo() holding from the outside.
const rowRenders: Record<string, number> = Object.create(null);

vi.mock("@epicgames/eds-react", async () => {
  const actual = await vi.importActual<typeof Eds>("@epicgames/eds-react");
  return {
    ...actual,
    Text: (props: { children?: unknown }) => {
      if (typeof props.children === "string") {
        rowRenders[props.children] = (rowRenders[props.children] ?? 0) + 1;
      }
      return createElement(actual.Text, props);
    },
  };
});

function live(name: string, parentId?: string): BranchInfo {
  return {
    id: name,
    name,
    isCurrent: false,
    ...(parentId ? { ancestors: [parentId] } : {}),
  };
}

function archived(name: string, parentId?: string): BranchInfo {
  return {
    id: name,
    name,
    isCurrent: false,
    archived: true,
    ...(parentId ? { ancestors: [parentId] } : {}),
  };
}

beforeEach(() => {
  for (const key of Object.keys(rowRenders)) delete rowRenders[key];
});

describe("BranchSidebar — row re-render isolation", () => {
  // Both roots are depth 0, so both start expanded and every row is visible.
  function twoTrees() {
    return render(
      <BranchSidebar
        branches={[
          live("alpha"),
          live("alpha-child", "alpha"),
          live("beta"),
          live("beta-child", "beta"),
        ]}
        onFocusBranch={vi.fn()}
        onSwitchBranch={vi.fn()}
      />
    );
  }

  it("collapsing one node does not re-render unrelated rows", () => {
    twoTrees();
    expect(rowRenders["alpha"]).toBe(1);

    fireEvent.click(screen.getByLabelText("Collapse beta"));

    // beta re-renders (its own isExpanded flipped); alpha is untouched.
    expect(rowRenders["beta"]).toBe(2);
    expect(rowRenders["alpha"]).toBe(1);
    expect(rowRenders["alpha-child"]).toBe(1);
  });

  it("selecting a row does not re-render unrelated rows", () => {
    twoTrees();

    fireEvent.click(screen.getByText("beta"));

    expect(rowRenders["alpha"]).toBe(1);
    expect(rowRenders["alpha-child"]).toBe(1);
  });

  // Hover state sits inside the memo'd row; held above the recursion it
  // re-rendered every descendant.
  it("hovering a parent does not re-render its children", () => {
    twoTrees();

    fireEvent.mouseEnter(screen.getByText("alpha"));

    expect(rowRenders["alpha-child"]).toBe(1);
  });
});

describe("BranchSidebar — stable rows across branch emissions", () => {
  it("does not re-render unchanged rows when equal branches are re-emitted", () => {
    const make = () => [
      live("alpha"),
      live("alpha-child", "alpha"),
      live("beta"),
    ];
    const onFocusBranch = vi.fn();
    const { rerender } = render(
      <BranchSidebar branches={make()} onFocusBranch={onFocusBranch} />
    );
    expect(rowRenders["alpha-child"]).toBe(1);

    rerender(<BranchSidebar branches={make()} onFocusBranch={onFocusBranch} />);

    expect(rowRenders["alpha"]).toBe(1);
    expect(rowRenders["alpha-child"]).toBe(1);
    expect(rowRenders["beta"]).toBe(1);
  });

  it("replaces only the personal branch path when its creator resolves", () => {
    const personal: BranchInfo = {
      ...live("p-branch", "alpha"),
      category: "personal",
      creator: "u1",
    };
    const branches = [live("alpha"), personal, live("beta")];
    const { rerender } = render(
      <BranchSidebar branches={branches} usersById={{}} />
    );
    expect(rowRenders["p-branch"]).toBe(1);

    rerender(
      <BranchSidebar branches={branches} usersById={{ u1: { name: "Ann" } }} />
    );

    expect(screen.getByText("Ann+anch")).toBeTruthy();
    expect(rowRenders["beta"]).toBe(1);
  });

  it("re-renders only the row whose branch changed", () => {
    const onFocusBranch = vi.fn();
    const { rerender } = render(
      <BranchSidebar
        branches={[live("alpha"), live("beta")]}
        onFocusBranch={onFocusBranch}
      />
    );
    rerender(
      <BranchSidebar
        branches={[live("alpha"), { ...live("beta"), isCurrent: true }]}
        onFocusBranch={onFocusBranch}
      />
    );

    expect(rowRenders["alpha"]).toBe(1);
    expect(rowRenders["beta"]).toBe(2);
  });
});

describe("BranchSidebar — archived grouping node (ref 20999)", () => {
  it("groups an orphan under an [Archived] node that is non-interactive", () => {
    const onFocusBranch = vi.fn();
    const onSwitchBranch = vi.fn();
    const onRequestDelete = vi.fn();

    // No resolvable ancestor → [Archived] node at the root (expanded by
    // default), so the orphan is visible without a manual expand.
    render(
      <BranchSidebar
        branches={[live("child", "gone")]}
        archivedBranches={[archived("gone")]}
        onFocusBranch={onFocusBranch}
        onSwitchBranch={onSwitchBranch}
        onRequestDelete={onRequestDelete}
      />
    );

    const archivedLabel = screen.getByText("[Archived] gone");
    expect(screen.getByText("child")).toBeTruthy();

    // Branch rows get role="button"; the grouping node must not.
    expect(archivedLabel.closest('[role="button"]')).toBeNull();

    fireEvent.click(archivedLabel);
    fireEvent.doubleClick(archivedLabel);
    fireEvent.contextMenu(archivedLabel);
    expect(onFocusBranch).not.toHaveBeenCalled();
    expect(onSwitchBranch).not.toHaveBeenCalled();
    expect(onRequestDelete).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText("child"));
    expect(onFocusBranch).toHaveBeenCalledTimes(1);
  });
});

describe("BranchSidebar — localization (ref 24134)", () => {
  // Switches language on an already-mounted sidebar, so this covers both the
  // in-component t() calls and the tree memo's i18n.language dep (archived
  // labels are translated outside React, in buildBranchTree).
  it("re-translates a mounted sidebar on language change", async () => {
    i18nInstance.addResourceBundle("xx", "translation", {
      "sidebar.noBranches": "Keine",
      "sidebar.archivedLabel": "[Archiviert] {{name}}",
    });
    try {
      const empty = render(<BranchSidebar branches={[]} />);
      expect(screen.getByText("No branches")).toBeTruthy();
      await act(async () => i18nInstance.changeLanguage("xx"));
      expect(screen.getByText("Keine")).toBeTruthy();
      empty.unmount();

      await act(async () => i18nInstance.changeLanguage("en"));
      render(
        <BranchSidebar
          branches={[live("child", "gone")]}
          archivedBranches={[archived("gone")]}
        />
      );
      expect(screen.getByText("[Archived] gone")).toBeTruthy();
      await act(async () => i18nInstance.changeLanguage("xx"));
      expect(screen.getByText("[Archiviert] gone")).toBeTruthy();
    } finally {
      await act(async () => i18nInstance.changeLanguage("en"));
    }
  });
});

describe("BranchSidebar — full name on hover (ref 24489)", () => {
  it("titles a personal branch row with the real branch name, not its short label", () => {
    const usersById = Object.assign(Object.create(null), {
      u1: { name: "Ada" },
    });
    render(
      <BranchSidebar
        branches={[
          {
            id: "p1",
            name: "users/ada/feature-long-name-abcd",
            isCurrent: false,
            category: "personal",
            creator: "u1",
          },
        ]}
        usersById={usersById}
        onFocusBranch={vi.fn()}
      />
    );

    const row = screen.getByRole("button", { name: "Ada+abcd" });
    expect(row.getAttribute("title")).toBe("users/ada/feature-long-name-abcd");
  });

  it("titles a deeply nested branch row with its full name", () => {
    render(
      <BranchSidebar
        branches={[live("root"), live("level-one-feature-branch", "root")]}
        onFocusBranch={vi.fn()}
      />
    );

    expect(
      screen
        .getByRole("button", { name: "level-one-feature-branch" })
        .getAttribute("title")
    ).toBe("level-one-feature-branch");
  });

  it("titles a group row with its full label", () => {
    render(
      <BranchSidebar
        branches={[live("child", "gone")]}
        archivedBranches={[archived("gone")]}
      />
    );

    const groupRow = screen.getByLabelText("[Archived] gone");
    expect(groupRow.getAttribute("role")).toBeNull();
    expect(groupRow.getAttribute("title")).toBe("[Archived] gone");
  });
});

describe("BranchSidebar — reveals the current branch", () => {
  function current(name: string, ancestors: string[]): BranchInfo {
    return { id: name, name, isCurrent: true, ancestors };
  }

  it("expands every ancestor of a deeply nested current branch", () => {
    render(
      <BranchSidebar
        branches={[
          live("main"),
          live("feature", "main"),
          current("feature-child", ["feature", "main"]),
          live("sibling", "main"),
          live("sibling-child", "sibling"),
        ]}
        onFocusBranch={vi.fn()}
      />
    );

    expect(screen.getByRole("button", { name: "feature-child" })).toBeTruthy();
    expect(screen.getByLabelText("Collapse feature")).toBeTruthy();
    // Unrelated subtrees keep the depth default.
    expect(screen.queryByRole("button", { name: "sibling-child" })).toBeNull();
  });

  it("reveals a branch that becomes current after mount", () => {
    const branches = [
      live("main"),
      live("feature", "main"),
      live("feature-child", "feature"),
    ];
    const { rerender } = render(
      <BranchSidebar branches={branches} onFocusBranch={vi.fn()} />
    );
    expect(screen.queryByRole("button", { name: "feature-child" })).toBeNull();

    rerender(
      <BranchSidebar
        branches={[
          live("main"),
          live("feature", "main"),
          current("feature-child", ["feature", "main"]),
        ]}
        onFocusBranch={vi.fn()}
      />
    );

    expect(screen.getByRole("button", { name: "feature-child" })).toBeTruthy();
  });

  it("keeps an ancestor collapsed once the user collapses it", () => {
    render(
      <BranchSidebar
        branches={[
          live("main"),
          live("feature", "main"),
          current("feature-child", ["feature", "main"]),
        ]}
        onFocusBranch={vi.fn()}
      />
    );

    fireEvent.click(screen.getByLabelText("Collapse feature"));

    expect(screen.queryByRole("button", { name: "feature-child" })).toBeNull();
  });
});

describe("BranchSidebar — large list virtualization", () => {
  it("renders only a viewport window when visible rows exceed the threshold", () => {
    const branches: BranchInfo[] = [
      live("main"),
      ...Array.from({ length: 250 }, (_, i) => live(`child-${i}`, "main")),
    ];
    render(<BranchSidebar branches={branches} onFocusBranch={vi.fn()} />);

    const renderedButtons = screen.getAllByRole("button");
    expect(renderedButtons.length).toBeLessThan(100);
    expect(screen.getByText("main")).toBeTruthy();
    expect(screen.getByText("child-0")).toBeTruthy();
    expect(screen.queryByText("child-249")).toBeNull();
  });

  it("includes the list offset when revealing a row in a virtualized sidebar", () => {
    const branches: BranchInfo[] = [
      live("main"),
      ...Array.from({ length: 250 }, (_, i) =>
        live(`child-${String(i).padStart(3, "0")}`, "main")
      ),
    ];
    const { container, rerender } = render(
      <div>
        <BranchSidebar branches={branches} onFocusBranch={vi.fn()} />
      </div>
    );
    const scroller = container.firstElementChild as HTMLDivElement;
    const list = scroller.querySelector("ul") as HTMLUListElement;
    Object.defineProperty(scroller, "clientHeight", {
      value: 200,
      configurable: true,
    });
    Object.defineProperty(list, "offsetTop", {
      value: 40,
      configurable: true,
    });

    rerender(
      <div>
        <BranchSidebar
          branches={branches}
          onFocusBranch={vi.fn()}
          revealRequest={{ branchId: "child-200", seq: 1 }}
        />
      </div>
    );

    expect(scroller.scrollTop).toBe(5500);
  });

  it("mounts far rows and unmounts early rows after a distant scroll", () => {
    const branches: BranchInfo[] = [
      live("main"),
      ...Array.from({ length: 250 }, (_, i) =>
        live(`child-${String(i).padStart(3, "0")}`, "main")
      ),
    ];
    const onFocusBranch = vi.fn();
    const { container } = render(
      <div>
        <BranchSidebar branches={branches} onFocusBranch={onFocusBranch} />
      </div>
    );
    const scroller = container.firstElementChild as HTMLDivElement;
    Object.defineProperty(scroller, "clientHeight", {
      value: 200,
      configurable: true,
    });

    scroller.scrollTop = 5000;
    fireEvent.scroll(scroller);

    expect(screen.queryByText("child-000")).toBeNull();
    expect(screen.getByText("child-178")).toBeTruthy();
    fireEvent.click(screen.getByText("child-178"));
    expect(onFocusBranch).toHaveBeenCalledWith(
      expect.objectContaining({ name: "child-178" })
    );
  });

  function bigTree() {
    return [
      live("main"),
      ...Array.from({ length: 250 }, (_, i) =>
        live(`child-${String(i).padStart(3, "0")}`, "main")
      ),
    ];
  }

  function mountScroller(revealRequest?: { branchId: string; seq: number }) {
    const branches = bigTree();
    const ui = (req?: { branchId: string; seq: number }) => (
      <div>
        <BranchSidebar
          branches={branches}
          onFocusBranch={vi.fn()}
          revealRequest={req}
        />
      </div>
    );
    const view = render(ui(revealRequest));
    const scroller = view.container.firstElementChild as HTMLDivElement;
    Object.defineProperty(scroller, "clientHeight", {
      value: 200,
      configurable: true,
    });
    return {
      scroller,
      rerenderWith: (r: typeof revealRequest) => view.rerender(ui(r)),
    };
  }

  it("reveals a row inside a collapsed ancestor, expanding it first", () => {
    const branches: BranchInfo[] = [
      live("main"),
      ...Array.from({ length: 120 }, (_, i) => live(`sib-${i}`, "main")),
      live("mid", "main"),
      live("deep", "mid"),
    ];
    const { rerender } = render(
      <BranchSidebar branches={branches} onFocusBranch={vi.fn()} />
    );
    fireEvent.click(screen.getByLabelText("Collapse main"));
    expect(screen.queryByText("sib-0")).toBeNull();

    rerender(
      <BranchSidebar
        branches={branches}
        onFocusBranch={vi.fn()}
        revealRequest={{ branchId: "deep", seq: 1 }}
      />
    );

    expect(screen.getByLabelText("Collapse main")).toBeTruthy();
    expect(screen.getByLabelText("Collapse mid")).toBeTruthy();
  });

  it("scrolls up to a row above the viewport", () => {
    const { scroller, rerenderWith } = mountScroller();
    scroller.scrollTop = 5000;
    rerenderWith({ branchId: "child-010", seq: 1 });

    // Row index 11, no list offset in jsdom: 4px padding + 11 rows.
    expect(scroller.scrollTop).toBe(4 + 11 * 28);
  });

  it("clears a sticky header above the list when scrolling up to a row", () => {
    const { scroller, rerenderWith } = mountScroller();
    const list = scroller.querySelector("ul") as HTMLUListElement;
    Object.defineProperty(list, "offsetTop", { value: 40, configurable: true });
    scroller.scrollTop = 5000;
    rerenderWith({ branchId: "child-010", seq: 1 });

    expect(scroller.scrollTop).toBe(4 + 11 * 28);
  });

  it("mounts far rows and unmounts early rows when the scroller scrolls", () => {
    const { scroller } = mountScroller();
    expect(screen.queryByText("child-200")).toBeNull();

    scroller.scrollTop = 5600;
    act(() => {
      fireEvent.scroll(scroller);
    });

    expect(screen.getByText("child-200")).toBeTruthy();
    expect(screen.queryByText("child-000")).toBeNull();
  });

  it("does not scroll when the revealed row is already visible", () => {
    const { scroller, rerenderWith } = mountScroller();
    scroller.scrollTop = 0;
    rerenderWith({ branchId: "child-002", seq: 1 });

    expect(scroller.scrollTop).toBe(0);
  });

  it("serves a reveal request once per seq", () => {
    const { scroller, rerenderWith } = mountScroller();
    rerenderWith({ branchId: "child-200", seq: 1 });
    const served = scroller.scrollTop;
    scroller.scrollTop = 0;

    rerenderWith({ branchId: "child-200", seq: 1 });
    expect(scroller.scrollTop).toBe(0);

    rerenderWith({ branchId: "child-200", seq: 2 });
    expect(scroller.scrollTop).toBe(served);
  });

  it("windows the list again after collapsing back under the threshold", () => {
    render(<BranchSidebar branches={bigTree()} onFocusBranch={vi.fn()} />);
    expect(screen.queryByText("child-249")).toBeNull();

    fireEvent.click(screen.getByLabelText("Collapse main"));

    expect(screen.queryByText("child-000")).toBeNull();
    fireEvent.click(screen.getByLabelText("Expand main"));
    expect(screen.queryByText("child-249")).toBeNull();
    expect(screen.getByText("child-000")).toBeTruthy();
  });
});

describe("BranchSidebar — horizontal scrolling for deep nesting", () => {
  it("sizes the list to its widest row so the scroller can overflow", () => {
    const names = ["a", "a/b", "a/b/c", "a/b/c/d", "a/b/c/d/e"];
    const branches = names.map((name, i) =>
      live(name, i > 0 ? names[i - 1] : undefined)
    );
    const { container } = render(
      <BranchSidebar
        branches={branches}
        archivedBranches={[]}
        usersById={{}}
        busyBranchId={null}
        selectedBranchId={null}
        revealRequest={null}
        onSelectBranch={vi.fn()}
      />
    );
    const list = container.querySelector("ul");
    expect(list).not.toBeNull();
    expect(list?.style.minWidth).toBe("max-content");
  });

  it("renders a deep leaf once its ancestors are expanded", () => {
    const names = ["a", "a/b", "a/b/c", "a/b/c/d", "a/b/c/d/e"];
    const branches = names.map((name, i) =>
      live(name, i > 0 ? names[i - 1] : undefined)
    );
    render(<BranchSidebar branches={branches} onFocusBranch={vi.fn()} />);
    for (const n of ["a", "a/b", "a/b/c", "a/b/c/d"]) {
      const btn = screen.queryByLabelText(`Expand ${n}`);
      if (btn) fireEvent.click(btn);
    }
    expect(screen.getByText("a/b/c/d/e")).toBeTruthy();
  });

  it("keeps the width floor constant while the window scrolls", () => {
    const longName = "a".repeat(80);
    const branches = [
      live("main"),
      ...Array.from({ length: 250 }, (_, i) =>
        live(i === 0 ? longName : `child-${i}`, "main")
      ),
    ];
    const { container } = render(
      <div style={{ height: 300, overflow: "auto" }}>
        <BranchSidebar branches={branches} onFocusBranch={vi.fn()} />
      </div>
    );
    const floorWidth = () =>
      container.querySelector<HTMLElement>(
        '[data-testid="branch-list-width-floor"]'
      )?.style.width;
    expect(screen.getByText(longName)).toBeTruthy();
    const before = floorWidth();
    const scroller = container.firstElementChild as HTMLElement;
    Object.defineProperty(scroller, "clientHeight", { value: 300 });
    act(() => {
      scroller.scrollTop = 28 * 200;
      fireEvent.scroll(scroller);
    });
    expect(screen.queryByText(longName)).toBeNull();
    expect(before).toBeTruthy();
    expect(floorWidth()).toBe(before);
  });

  it("keeps a width floor in virtualized lists independent of the mounted window", () => {
    const longName = "x".repeat(80);
    const branches = [
      live("main"),
      ...Array.from({ length: 250 }, (_, i) =>
        live(i === 249 ? longName : `child-${i}`, "main")
      ),
    ];
    const { container } = render(
      <BranchSidebar branches={branches} onFocusBranch={vi.fn()} />
    );
    expect(screen.queryByText(longName)).toBeNull();
    const floor = container.querySelector<HTMLElement>(
      '[data-testid="branch-list-width-floor"]'
    );
    expect(floor).not.toBeNull();
    expect(parseInt(floor?.style.width ?? "0", 10)).toBeGreaterThan(
      longName.length * 8
    );
  });
});

describe("BranchSidebar — Only mine hint", () => {
  it("shows no hint without onShowAllRemote", () => {
    render(<BranchSidebar branches={[live("main")]} />);
    expect(screen.queryByRole("button", { name: "Show all" })).toBe(null);
  });

  it("explains the scope above the list and Show all broadens it", () => {
    const onShowAllRemote = vi.fn();
    render(
      <BranchSidebar
        branches={[live("main")]}
        onShowAllRemote={onShowAllRemote}
      />
    );
    expect(
      screen.getByText("Only your remote branches are shown.")
    ).toBeTruthy();
    expect(screen.getByText("main")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show all" }));
    expect(onShowAllRemote).toHaveBeenCalledTimes(1);
  });

  it("shows the hint alongside No branches when the list is empty", () => {
    render(<BranchSidebar branches={[]} onShowAllRemote={vi.fn()} />);
    expect(screen.getByText("No branches")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Show all" })).toBeTruthy();
  });
});
