// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// @vitest-environment jsdom

import { fireEvent, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { BranchFilterChipsConnected } from "../BranchFilterChipsConnected";
import { renderWithBranchStore } from "./renderWithBranchStore";

const ALL = ["local", "remote", "archived"] as const;

describe("BranchFilterChipsConnected", () => {
  it("[mine-scope] offers Only mine / All only while Remote is on", () => {
    const { store } = renderWithBranchStore(
      <BranchFilterChipsConnected locations={ALL} />
    );
    expect(screen.queryByRole("button", { name: "Only mine" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Remote" }));
    expect(
      screen
        .getByRole("button", { name: "Only mine" })
        .getAttribute("aria-pressed")
    ).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: "All" }));
    expect(store.getState().global.branchFilter?.remoteScope).toBe("all");
    // Unpressing the current choice keeps it.
    fireEvent.click(screen.getByRole("button", { name: "All" }));
    expect(store.getState().global.branchFilter?.remoteScope).toBe("all");
  });

  it("chips reflect and update the filter", () => {
    const { store } = renderWithBranchStore(
      <BranchFilterChipsConnected locations={ALL} />
    );

    expect(
      screen.getByRole("button", { name: "Local" }).getAttribute("aria-pressed")
    ).toBe("true");
    expect(
      screen
        .getByRole("button", { name: "Remote" })
        .getAttribute("aria-pressed")
    ).toBe("false");

    fireEvent.click(screen.getByRole("button", { name: "Remote" }));
    expect(store.getState().global.branchFilter).toEqual({
      local: true,
      remote: true,
      archived: false,
      remoteScope: "mine",
    });
    expect(
      screen
        .getByRole("button", { name: "Remote" })
        .getAttribute("aria-pressed")
    ).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: "Local" }));
    expect(store.getState().global.branchFilter.local).toBe(false);
  });

  it("remote chip hidden for local-only repo", () => {
    renderWithBranchStore(<BranchFilterChipsConnected locations={ALL} />, {
      isLocalOnly: true,
    });

    expect(screen.queryByRole("button", { name: "Remote" })).toBeNull();
    expect(screen.getByRole("button", { name: "Archived" })).toBeTruthy();
  });

  it("keeps Local on in a local-only repo with nothing else on", () => {
    const { store } = renderWithBranchStore(
      <BranchFilterChipsConnected locations={ALL} />,
      {
        isLocalOnly: true,
        filter: {
          local: false,
          remote: true,
          archived: false,
          remoteScope: "mine",
        },
      }
    );

    const local = screen.getByRole("button", { name: "Local" });
    expect(local.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(local);
    expect(store.getState().global.branchFilter.remote).toBe(true);
    expect(local.getAttribute("aria-pressed")).toBe("true");
  });

  // Not disabled: a disabled pressed chip looks off.
  it("the only pressed chip stays on, enabled, when clicked", () => {
    const { store } = renderWithBranchStore(
      <BranchFilterChipsConnected locations={ALL} />,
      {
        filter: {
          local: false,
          remote: true,
          archived: false,
          remoteScope: "mine",
        },
      }
    );

    const remote = screen.getByRole("button", {
      name: "Remote",
    }) as HTMLButtonElement;
    expect(remote.disabled).toBe(false);
    fireEvent.click(remote);
    expect(store.getState().global.branchFilter).toEqual({
      local: false,
      remote: true,
      archived: false,
      remoteScope: "mine",
    });
    expect(remote.getAttribute("aria-pressed")).toBe("true");
  });

  it("ignores turning Local off while Remote is off, even with Archived on", () => {
    const { store } = renderWithBranchStore(
      <BranchFilterChipsConnected locations={ALL} />,
      {
        filter: {
          local: true,
          remote: false,
          archived: true,
          remoteScope: "mine",
        },
      }
    );

    fireEvent.click(screen.getByRole("button", { name: "Local" }));

    expect(store.getState().global.branchFilter.local).toBe(true);
    expect(
      screen.getByRole("button", { name: "Local" }).getAttribute("aria-pressed")
    ).toBe("true");
  });

  it("ignores turning Local off in a repo with no server", () => {
    const { store } = renderWithBranchStore(
      <BranchFilterChipsConnected locations={ALL} />,
      {
        isLocalOnly: true,
        filter: {
          local: true,
          remote: true,
          archived: true,
          remoteScope: "mine",
        },
      }
    );

    fireEvent.click(screen.getByRole("button", { name: "Local" }));

    expect(store.getState().global.branchFilter.local).toBe(true);
  });

  it("renders nothing when a local-only repo leaves one location", () => {
    const { container } = renderWithBranchStore(
      <BranchFilterChipsConnected locations={["local", "remote"]} />,
      { isLocalOnly: true }
    );

    expect(container.querySelector("button")).toBeNull();
  });
});
