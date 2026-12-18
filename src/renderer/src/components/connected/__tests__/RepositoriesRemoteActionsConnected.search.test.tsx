// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// @vitest-environment jsdom

import { spacing } from "@renderer/theme/spacing";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { SliceRepository } from "@renderer/state/slices/repositoriesSlice";
import type { Ref } from "react";

const searchProps = vi.hoisted(() => ({
  current: null as { css?: object } | null,
}));
const tableProps = vi.hoisted(() => ({
  current: null as { repos: SliceRepository[]; emptyTitle?: string } | null,
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@renderer/state/hooks", () => ({ useAppDispatch: () => () => {} }));
vi.mock("redux-first-history", () => ({ push: vi.fn() }));
// Mirrors the EDS contract: with onClear supplied, the clear button calls it
// instead of onChange("").
vi.mock("@epicgames/eds-react", () => ({
  SearchInput: (props: {
    css?: object;
    label: string;
    clearLabel: string;
    value: string;
    onChange: (value: string) => void;
    onClear?: () => void;
    inputProps?: { ref?: Ref<HTMLInputElement> };
  }) => {
    searchProps.current = props;
    return (
      <>
        <input
          {...props.inputProps}
          aria-label={props.label}
          value={props.value}
          onChange={(e) => props.onChange(e.target.value)}
        />
        <button onClick={props.onClear}>{props.clearLabel}</button>
      </>
    );
  },
}));
vi.mock("@renderer/components/connected/CloneRepositoryModalConnected", () => ({
  CloneRepositoryModalConnected: () => null,
}));
vi.mock("@renderer/components/connected/CreateRepositoryFormConnected", () => ({
  CreateRepositoryFormConnected: () => null,
}));
vi.mock(
  "@renderer/components/connected/NewRepositoryDropdownConnected",
  () => ({
    NewRepositoryDropdownConnected: () => null,
  })
);
vi.mock(
  "@renderer/components/connected/RepositoriesRemoteHeaderConnected",
  () => ({ RepositoriesRemoteHeaderConnected: () => null })
);
vi.mock("@renderer/components/LoadingProgressBar", () => ({
  LoadingProgressBar: () => null,
}));
vi.mock("@renderer/components/RepositoriesTable", () => ({
  RepositoriesTable: (props: {
    repos: SliceRepository[];
    emptyTitle?: string;
  }) => {
    tableProps.current = props;
    return <div>{props.repos.length ? null : props.emptyTitle}</div>;
  },
}));

const { RepositoriesRemoteActionsConnected } =
  await import("../RepositoriesRemoteActionsConnected");

const baseProps = {
  pageTitle: "All",
  filteredRepos: [],
  isLoading: false,
  serverUrl: "lores://server-a",
  onCreated: () => {},
  onSearchClear: () => {},
};

describe("RepositoriesRemoteActionsConnected — search input", () => {
  it("renders the search input bound to the current value", () => {
    render(
      <RepositoriesRemoteActionsConnected
        {...baseProps}
        searchValue="fort"
        onSearchChange={() => {}}
      />
    );

    expect(
      screen.getByLabelText<HTMLInputElement>("repositories.search.placeholder")
        .value
    ).toBe("fort");
  });

  it("reports every keystroke to the page", () => {
    const onSearchChange = vi.fn();
    render(
      <RepositoriesRemoteActionsConnected
        {...baseProps}
        searchValue=""
        onSearchChange={onSearchChange}
      />
    );

    fireEvent.change(screen.getByLabelText("repositories.search.placeholder"), {
      target: { value: "do" },
    });

    expect(onSearchChange).toHaveBeenCalledWith("do");
  });

  it("routes the clear button to the page's instant reset", () => {
    const onSearchClear = vi.fn();
    const onSearchChange = vi.fn();
    render(
      <RepositoriesRemoteActionsConnected
        {...baseProps}
        searchValue="fort"
        onSearchChange={onSearchChange}
        onSearchClear={onSearchClear}
      />
    );

    fireEvent.click(screen.getByText("repositories.search.clear"));

    expect(onSearchClear).toHaveBeenCalledTimes(1);
    expect(onSearchChange).not.toHaveBeenCalled();
  });

  it("returns focus to the search input after clearing", () => {
    render(
      <RepositoriesRemoteActionsConnected
        {...baseProps}
        searchValue="fort"
        onSearchChange={() => {}}
      />
    );
    const clearButton = screen.getByText("repositories.search.clear");
    clearButton.focus();

    fireEvent.click(clearButton);

    expect(document.activeElement).toBe(
      screen.getByLabelText("repositories.search.placeholder")
    );
  });

  it("passes the no-matches title through to the table", () => {
    render(
      <RepositoriesRemoteActionsConnected
        {...baseProps}
        emptyTitle='No repositories match "zzz"'
        searchValue="zzz"
        onSearchChange={() => {}}
      />
    );

    expect(screen.getByText('No repositories match "zzz"')).toBeTruthy();
  });
});

describe("RepositoriesRemoteActionsConnected — header layout", () => {
  it("gives the header search a minimum width so it cannot collapse beside the New repository button", () => {
    render(
      <RepositoriesRemoteActionsConnected
        {...baseProps}
        searchValue=""
        onSearchChange={() => {}}
      />
    );

    expect(searchProps.current?.css).toMatchObject({
      flex: 1,
      minWidth: spacing(40),
    });
  });
});
