// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// @vitest-environment jsdom

import { resetResizableSessionSizes } from "@renderer/hooks/useResizable";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { SidebarLayout } from "../SidebarLayout";

const api = vi.hoisted(() => ({
  loadAppSettings: vi.fn(),
  saveAppSettings: vi.fn(),
}));

const initialSettings = vi.hoisted(
  () => ({}) as { fileBrowserSidebarWidth?: number }
);

vi.mock("@renderer/utils/appSettings", () => ({
  initialSettings: Promise.resolve(initialSettings),
}));
vi.mock("@renderer/components/plugins/OverridableSlot", () => ({
  OverridableSlot: ({ children }: { children?: unknown }) => children,
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const WINDOW_WIDTH = 1000;
const MIN = 150;
const MAX = 400;

async function setup(initialWidth = 200) {
  await act(async () => {
    render(
      <SidebarLayout sidebar={<div data-testid="sidebar-body" />}>
        content
      </SidebarLayout>
    );
  });
  const handle = screen.getByRole("separator");
  const sidebar = screen.getByTestId("sidebar-body").parentElement!;
  let width = initialWidth;
  sidebar.getBoundingClientRect = () => ({ left: 0, width }) as DOMRect;
  const style = sidebar.style;
  Object.defineProperty(style, "width", {
    configurable: true,
    get: () => `${width}px`,
    set: (v: string) => {
      width = parseFloat(v);
    },
  });
  return { handle, sidebar, getWidth: () => width };
}

describe("SidebarLayout resize handle", () => {
  beforeEach(() => {
    delete initialSettings.fileBrowserSidebarWidth;
    resetResizableSessionSizes();
    window.innerWidth = WINDOW_WIDTH;
    api.loadAppSettings.mockReset().mockResolvedValue({ theme: "x" });
    api.saveAppSettings.mockReset().mockResolvedValue(undefined);
    (window as unknown as { api: typeof api }).api = api;
    Element.prototype.setPointerCapture = vi.fn();
    Element.prototype.releasePointerCapture = vi.fn();
  });

  it("aligns the header with the outer tree and ignores the nested changes pane", async () => {
    let notify: (width: number) => void = () => {};
    const observe = vi.fn();
    const disconnect = vi.fn();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe = observe;
        disconnect = disconnect;
        constructor(callback: (entries: unknown[]) => void) {
          notify = (width) =>
            callback([{ borderBoxSize: [{ inlineSize: width }] }]);
        }
      }
    );
    try {
      let view!: ReturnType<typeof render>;
      await act(async () => {
        view = render(
          <div data-repository-layout="" data-testid="repo">
            <SidebarLayout sidebar="tree">
              <SidebarLayout nested sidebar="changes">
                diff
              </SidebarLayout>
            </SidebarLayout>
          </div>
        );
      });
      const layout = screen.getByTestId("repo");
      await screen.findByText("changes");
      expect(observe).toHaveBeenCalledTimes(1);
      expect(observe.mock.calls[0][0]).toBe(screen.getByText("tree"));
      notify(480);
      expect(layout.style.getPropertyValue("--repository-sidebar-width")).toBe(
        "480px"
      );
      notify(320);
      expect(layout.style.getPropertyValue("--repository-sidebar-width")).toBe(
        "320px"
      );
      view.unmount();
      expect(disconnect).toHaveBeenCalledOnce();
      expect(layout.style.getPropertyValue("--repository-sidebar-width")).toBe(
        ""
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("is focusable and exposes separator semantics", async () => {
    const { handle } = await setup();
    expect(handle.tabIndex).toBe(0);
    handle.focus();
    expect(document.activeElement).toBe(handle);
    expect(handle.getAttribute("aria-orientation")).toBe("vertical");
    expect(handle.getAttribute("aria-label")).toBe("sidebar.resizeAriaLabel");
    expect(handle.getAttribute("aria-valuemin")).toBe(String(MIN));
    expect(handle.getAttribute("aria-valuemax")).toBe(String(MAX));
  });

  it("steps with arrow keys and updates aria-valuenow", async () => {
    const { handle, getWidth } = await setup(200);
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(getWidth()).toBe(216);
    expect(handle.getAttribute("aria-valuenow")).toBe("216");
    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    expect(getWidth()).toBe(184);
    expect(handle.getAttribute("aria-valuenow")).toBe("184");
  });

  it("jumps to bounds with Home/End and clamps arrow steps", async () => {
    const { handle, getWidth } = await setup(200);
    fireEvent.keyDown(handle, { key: "End" });
    expect(getWidth()).toBe(MAX);
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(getWidth()).toBe(MAX);
    fireEvent.keyDown(handle, { key: "Home" });
    expect(getWidth()).toBe(MIN);
    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    expect(getWidth()).toBe(MIN);
    expect(handle.getAttribute("aria-valuenow")).toBe(String(MIN));
  });

  it("ignores other keys", async () => {
    const { handle, getWidth } = await setup(200);
    fireEvent.keyDown(handle, { key: "a" });
    expect(getWidth()).toBe(200);
  });

  it("persists the width on key up", async () => {
    const { handle } = await setup(200);
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(api.saveAppSettings).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.keyUp(handle, { key: "ArrowRight" });
    });
    expect(api.saveAppSettings).toHaveBeenCalledWith({
      fileBrowserSidebarWidth: 216,
    });
  });

  it("still resizes and persists on pointer drag", async () => {
    const { handle, getWidth } = await setup(200);
    fireEvent.pointerDown(handle, { pointerId: 1 });
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 300 });
    expect(getWidth()).toBe(300);
    expect(handle.getAttribute("aria-valuenow")).toBe("300");
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 900 });
    expect(getWidth()).toBe(MAX);
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 5 });
    expect(getWidth()).toBe(MIN);
    await act(async () => {
      fireEvent.pointerUp(window, { pointerId: 1 });
    });
    expect(api.saveAppSettings).toHaveBeenCalledWith({
      fileBrowserSidebarWidth: MIN,
    });
  });

  it("clamps the width into the new bounds on window resize", async () => {
    initialSettings.fileBrowserSidebarWidth = 200;
    const { handle, getWidth } = await setup(200);
    window.innerWidth = 2000;
    fireEvent(window, new Event("resize"));
    expect(getWidth()).toBe(300);
    expect(handle.getAttribute("aria-valuenow")).toBe("300");
  });

  it("restores the saved width", async () => {
    initialSettings.fileBrowserSidebarWidth = 321;
    await act(async () => {
      render(
        <SidebarLayout sidebar={<div data-testid="sidebar-body" />}>
          content
        </SidebarLayout>
      );
    });
    const sidebar = screen.getByTestId("sidebar-body").parentElement!;
    expect(sidebar.style.width).toBe("321px");
  });
});
