// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// The tabs stay usable while a branch switch runs; the views behind them show
// their own switching state instead of the tabs being blocked.

import { configureStore } from "@reduxjs/toolkit";
import { __resetContributionRegistryForTests } from "@renderer/plugins/contributionRegistry";
import { loreBranchSwitch } from "@renderer/state/actions/loreBranchSwitch";
import branchesReducer from "@renderer/state/slices/branchesSlice";
import pluginContributionsReducer from "@renderer/state/slices/pluginContributionsSlice";
import pluginsScreenReducer from "@renderer/state/slices/pluginsScreenSlice";
import repositoriesReducer from "@renderer/state/slices/repositoriesSlice";
import i18n from "@renderer/utils/i18n";
import {
  buildBranchesUrl,
  buildFileBrowserUrl,
  buildRevisionsUrl,
  buildSubmitFlowUrl,
} from "@renderer/utils/urlHelpers";
import { fireEvent, render, screen } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { Provider } from "react-redux";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { NavigationTabsConnected } from "../NavigationTabsConnected";

vi.mock("electron-log", () => {
  const fns = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { default: fns, ...fns };
});

const REPO = "repo-1";
const BRANCHES_PATH = buildBranchesUrl(REPO);

function setupDuringSwitch() {
  const store = configureStore({
    reducer: {
      repositories: repositoriesReducer,
      branches: branchesReducer,
      pluginsScreen: pluginsScreenReducer,
      pluginContributions: pluginContributionsReducer,
    },
    preloadedState: {
      repositories: {
        list: { [REPO]: { id: REPO, statusRevision: { branchName: "main" } } },
        lastLoadedRepositoryHash: REPO,
        repositoryLoadError: null,
        currentUserOrgName: null,
        repoLastUpdated: {},
      },
    } as never,
  });
  store.dispatch(
    loreBranchSwitch.pending("switch-1", {
      repositoryPath: "/repos/repo-1",
      repositoryId: REPO,
      branch: "feature",
      showProgress: true,
    })
  );

  render(
    <I18nextProvider i18n={i18n}>
      <Provider store={store}>
        <MemoryRouter initialEntries={[BRANCHES_PATH]}>
          <NavigationTabsConnected />
          <Probe />
        </MemoryRouter>
      </Provider>
    </I18nextProvider>
  );
  return store;
}

function Probe() {
  return <span data-testid="pathname">{useLocation().pathname}</span>;
}

// generatePath leaves a trailing slash for an empty splat; the router may not.
const withoutTrailingSlash = (path: string | null | undefined) =>
  path?.replace(/\/$/, "");

const pathname = () =>
  withoutTrailingSlash(screen.getByTestId("pathname").textContent);

const clickTab = (label: string) => {
  const tab = screen
    .getAllByText(label)
    .map((element) => element.closest("a"))
    .find((link) => link !== null);
  if (!tab) throw new Error(`no link for the ${label} tab`);
  fireEvent.click(tab);
};

beforeEach(() => {
  __resetContributionRegistryForTests();
  (window as unknown as { electron: unknown }).electron = {
    ipcRenderer: {
      invoke: vi.fn(async () => undefined),
      on: vi.fn(() => () => {}),
      send: vi.fn(),
      off: vi.fn(),
    },
  };
});

afterEach(() => {
  __resetContributionRegistryForTests();
});

describe("NavigationTabsConnected — during a branch switch", () => {
  it("exposes Changes alongside Workspace and History and moves Branches out of the top level", () => {
    setupDuringSwitch();
    expect(screen.queryByText("Branches")).toBeNull();
    clickTab("Changes");
    expect(pathname()).toBe(withoutTrailingSlash(buildSubmitFlowUrl(REPO)));
  });

  it("f26911-2: clicking the History tab navigates straight away", () => {
    const store = setupDuringSwitch();
    expect(store.getState().branches.isSwitchingBranch).toBe(true);

    clickTab("History");

    expect(pathname()).toBe(withoutTrailingSlash(buildRevisionsUrl(REPO)));
  });

  it("f26911-2: clicking the Workspace tab navigates straight away", () => {
    const store = setupDuringSwitch();
    expect(store.getState().branches.isSwitchingBranch).toBe(true);

    clickTab("Workspace");

    expect(pathname()).toBe(
      withoutTrailingSlash(buildFileBrowserUrl(REPO, "main"))
    );
  });
});
