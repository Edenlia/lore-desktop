// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RepositorySettingsConnected } from "./RepositorySettingsConnected";

const repo = {
  repositoryName: "Sample",
  repositoryPath: "/sample",
  id: "repo-id",
  serverUrl: "lores://old",
  currentUser: { name: "Tester" },
};
const state = {
  servers: { list: [] },
  repositories: { lastLoadedRepositoryHash: "key", list: { key: repo } },
};
const change = vi.fn();
const dispatch = vi.fn();
vi.mock("@renderer/state/hooks", () => ({
  useAppSelector: (select: (s: unknown) => unknown) => select(state),
  useAppStore: () => ({ getState: () => state }),
  useAppDispatch: () => dispatch,
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@renderer/state/actions/loreLoadRepository", () => ({
  loreLoadRepository: (a: unknown) => a,
}));
vi.mock("@renderer/state/actions/loreRepositoryList", () => ({
  loreRepositoryList: (a: unknown) => a,
}));
vi.mock("@renderer/components/connected/RepositoryViewModalConnected", () => ({
  RepositoryViewModalConnected: () => null,
}));
afterEach(() => {
  vi.unstubAllGlobals();
});
beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    }
  );

  vi.clearAllMocks();
  Object.defineProperty(window, "api", {
    configurable: true,
    value: { changeRepositoryEndpoint: change },
  });
});
async function open() {
  render(<RepositorySettingsConnected />);
  fireEvent.click(screen.getByLabelText("repoSettings.title"));
  const input = await screen.findByRole("textbox");
  fireEvent.change(input, { target: { value: "lores://nas:41337" } });
  return screen.getByText("repoSettings.change");
}
describe("Repository settings", () => {
  it("checks the active server without loading status", async () => {
    render(<RepositorySettingsConnected />);
    dispatch.mockReturnValue({ unwrap: async () => [{ id: repo.id }] });
    fireEvent.click(screen.getByLabelText("repoSettings.connection"));
    fireEvent.click(await screen.findByText("repoSettings.check"));
    expect(await screen.findByText("repoSettings.verified")).toBeTruthy();
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({
      serverUrl: repo.serverUrl,
    });
  });
  it("rejects the same name with a different ID", async () => {
    dispatch.mockReturnValue({
      unwrap: async () => [{ id: "other", name: repo.repositoryName }],
    });
    fireEvent.click(await open());
    expect(await screen.findByText("repoSettings.mismatch")).toBeTruthy();
    expect(change).not.toHaveBeenCalled();
  });
  it("confirms a match before changing this workspace and refreshes without a scan", async () => {
    change.mockResolvedValue(true);
    dispatch.mockReturnValue({ unwrap: async () => [{ id: repo.id }] });
    fireEvent.click(await open());
    await waitFor(() =>
      expect(change).toHaveBeenCalledWith(
        repo.repositoryPath,
        repo.serverUrl,
        "lores://nas:41337"
      )
    );
    expect(dispatch).toHaveBeenLastCalledWith(
      expect.objectContaining({
        path: repo.repositoryPath,
        statusArgs: { scan: false, staged: true },
      })
    );
  });
});
