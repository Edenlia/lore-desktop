// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// @vitest-environment jsdom

import { addAlertBanner } from "@renderer/state/slices/alertBannersSlice";
import {
  removeRepository,
  setRepositoriesMissing,
} from "@renderer/state/slices/repositoriesSlice";
import { spacing } from "@renderer/theme/spacing";
import { hashRepositoryPath } from "@shared/hashRepositoryPath";
import { act, render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { UnknownAction } from "@reduxjs/toolkit";
import type { SliceRepository } from "@renderer/state/slices/repositoriesSlice";
import type { RepositoryActionResult } from "@shared/fs";

const REPO = {
  id: "1",
  repositoryName: "Fortuna",
  repositoryPath: "/repos/a",
} as SliceRepository;

const harness = vi.hoisted(() => ({
  loadRejection: undefined as unknown,
  // When set, a dispatched load resolves with it instead of rejecting.
  loadResult: undefined as unknown,
  confirmResponse: "confirm" as string,
  state: {
    global: { lastUsedRepositoryLocation: "" },
    repositories: { list: {} as Record<string, unknown> },
  },
  dispatched: [] as UnknownAction[],
  onOpen: null as ((repo: SliceRepository) => Promise<void>) | null,
  onOpenFolder: null as ((repo: SliceRepository) => Promise<void>) | null,
  onLocate: null as ((repo: SliceRepository) => Promise<void>) | null,
  onRemove: null as ((repo: SliceRepository) => Promise<void>) | null,
  tagLabels: [] as string[],
  searchCss: undefined as object | undefined,
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@renderer/state/actions/loreLoadRepository", () => ({
  loreLoadRepository: () => ({ type: "lore/loadRepository" }),
  openRepositoryOperation: () => "op-test",
}));
vi.mock("@renderer/state/actions/loreRefreshLocalRepositories", () => ({
  loreRefreshLocalRepositories: () => ({ type: "lore/refreshLocal" }),
}));
vi.mock("@renderer/state/actions/confirmationDialog", () => ({
  confirmationDialog: (args: unknown) => ({
    type: "confirmationDialog",
    args,
  }),
  ConfirmationDialogResponse: { CONFIRM: "confirm", CANCEL: "cancel" },
}));
vi.mock("@renderer/state/hooks", () => ({
  useAppDispatch: () => (action: UnknownAction) => {
    harness.dispatched.push(action);
    if (action.type === "lore/loadRepository") {
      return {
        unwrap: () =>
          harness.loadResult !== undefined
            ? Promise.resolve(harness.loadResult)
            : Promise.reject(harness.loadRejection),
      };
    }
    if (action.type === "confirmationDialog") {
      return {
        unwrap: () => Promise.resolve({ response: harness.confirmResponse }),
      };
    }
    return action;
  },
  useAppSelector: (selector: (state: unknown) => unknown) =>
    selector(harness.state),
  useAppStore: () => ({ getState: () => harness.state }),
}));
vi.mock("@renderer/utils/runtimeSettings", () => ({
  // Pre-resolved so React's use() reads it without suspending.
  runtimeSettings: Object.assign(Promise.resolve({ token: undefined }), {
    status: "fulfilled",
    value: { token: undefined },
  }),
}));
vi.mock("redux-first-history", () => ({ push: vi.fn() }));
vi.mock("@epicgames/eds-react", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ArrowsRotateRightIcon: () => null,
  Button: () => null,
  Chip: () => null,
  ProgressIndicator: () => null,
  SearchInput: ({ css }: { css?: object }) => {
    harness.searchCss = css;
    return null;
  },
  Tag: ({ label }: { label: string }) => {
    harness.tagLabels.push(label);
    return null;
  },
  Text: () => null,
  Tooltip: () => null,
}));
vi.mock("@renderer/layouts/CenteredContentLayout", () => ({
  CenteredContentLayout: () => null,
}));
vi.mock("@renderer/components/connected/CloneRepositoryModalConnected", () => ({
  CloneRepositoryModalConnected: () => null,
}));
vi.mock("@renderer/components/connected/CreateRepositoryFormConnected", () => ({
  CreateRepositoryFormConnected: () => null,
}));
vi.mock(
  "@renderer/components/connected/DeleteRepositoryDialogConnected",
  () => ({ DeleteRepositoryDialogConnected: () => null })
);
vi.mock("../NewRepositoryDropdownConnected", () => ({
  NewRepositoryDropdownConnected: () => null,
}));
vi.mock("@renderer/components/LoadingProgressBar", () => ({
  LoadingProgressBar: () => null,
}));
vi.mock("@renderer/components/RepositoriesTable", () => ({
  RepositoriesTable: (props: {
    onOpen: (repo: SliceRepository) => Promise<void>;
    onOpenFolder: (repo: SliceRepository) => Promise<void>;
    onLocate: (repo: SliceRepository) => Promise<void>;
    onRemove: (repo: SliceRepository) => Promise<void>;
  }) => {
    harness.onOpen = props.onOpen;
    harness.onOpenFolder = props.onOpenFolder;
    harness.onLocate = props.onLocate;
    harness.onRemove = props.onRemove;
    return null;
  },
}));

const api = {
  checkRepositoryExists: vi.fn((_path: string) => Promise.resolve(true)),
  openRepositoryFolder: vi.fn(
    (_key: string): Promise<RepositoryActionResult> =>
      Promise.resolve({ ok: true })
  ),
  confirmRepositoryAdmission: vi.fn(
    (_key: string, _path: string): Promise<RepositoryActionResult> =>
      Promise.resolve({ ok: true })
  ),
  openDirectory: vi.fn(
    (_purpose: string, _defaultPath?: string) =>
      Promise.resolve({ canceled: true }) as Promise<{
        canceled: boolean;
        path?: string;
      }>
  ),
  getDefaultRepositoryLocation: vi.fn(() => Promise.resolve("/repos")),
};
(window as unknown as { api: unknown }).api = api;

const { RepositoriesLocalActionsConnected } =
  await import("../RepositoriesLocalActionsConnected");

const openRepoRejectingWith = async (rejection: unknown) => {
  harness.loadRejection = rejection;
  render(
    <RepositoriesLocalActionsConnected
      pageTitle="Local"
      filteredRepos={[REPO]}
      searchValue=""
      onSearchChange={() => {}}
      onSearchClear={() => {}}
    />
  );
  await act(() => harness.onOpen!(REPO));
};

const banners = () => harness.dispatched.filter(addAlertBanner.match);

const REPO_KEY = hashRepositoryPath(REPO.repositoryPath);

const renderActions = () =>
  render(
    <RepositoriesLocalActionsConnected
      pageTitle="Local"
      filteredRepos={[REPO]}
      searchValue=""
      onSearchChange={() => {}}
      onSearchClear={() => {}}
    />
  );

beforeEach(() => {
  harness.dispatched = [];
  harness.loadResult = undefined;
  harness.loadRejection = undefined;
  harness.confirmResponse = "confirm";
  harness.state = {
    global: { lastUsedRepositoryLocation: "" },
    repositories: { list: {} },
  };
  harness.onOpen = null;
  harness.onOpenFolder = null;
  harness.onLocate = null;
  harness.onRemove = null;
  harness.tagLabels = [];
  harness.searchCss = undefined;
  api.checkRepositoryExists.mockReset();
  api.checkRepositoryExists.mockResolvedValue(true);
  api.openRepositoryFolder.mockReset();
  api.openRepositoryFolder.mockResolvedValue({ ok: true });
  api.confirmRepositoryAdmission.mockReset();
  api.confirmRepositoryAdmission.mockResolvedValue({ ok: true });
  api.openDirectory.mockReset();
  api.openDirectory.mockResolvedValue({ canceled: true });
  api.getDefaultRepositoryLocation.mockReset();
  api.getDefaultRepositoryLocation.mockResolvedValue("/repos");
});

describe("RepositoriesLocalActionsConnected — open folder", () => {
  const openFolder = async () => {
    renderActions();
    await act(() => harness.onOpenFolder!(REPO));
  };

  it("asks main to reveal the entry by key, not by path", async () => {
    await openFolder();

    expect(api.openRepositoryFolder).toHaveBeenCalledExactlyOnceWith(REPO_KEY);
    expect(api.confirmRepositoryAdmission).not.toHaveBeenCalled();
    expect(banners()).toHaveLength(0);
  });

  it("targets the missing entry's own key when another clone shares its id", async () => {
    const missing = {
      ...REPO,
      repositoryPath: "/repos/gone",
      isMissing: true,
    } as SliceRepository;
    renderActions();
    await act(() => harness.onOpenFolder!(missing));

    expect(api.openRepositoryFolder).toHaveBeenCalledExactlyOnceWith(
      hashRepositoryPath("/repos/gone")
    );
    expect(api.openRepositoryFolder).not.toHaveBeenCalledWith(REPO_KEY);
  });

  it("has main confirm an unregistered entry, then retries once", async () => {
    api.openRepositoryFolder.mockResolvedValueOnce({
      ok: false,
      reason: "not-registered",
    });

    await openFolder();

    expect(api.confirmRepositoryAdmission).toHaveBeenCalledExactlyOnceWith(
      REPO_KEY,
      REPO.repositoryPath
    );
    expect(api.openRepositoryFolder).toHaveBeenCalledTimes(2);
    expect(banners()).toHaveLength(0);
  });

  it("does nothing more when the user cancels main's dialog", async () => {
    api.openRepositoryFolder.mockResolvedValueOnce({
      ok: false,
      reason: "not-registered",
    });
    api.confirmRepositoryAdmission.mockResolvedValueOnce({
      ok: false,
      reason: "declined",
    });

    await openFolder();

    expect(api.openRepositoryFolder).toHaveBeenCalledTimes(1);
    expect(banners()).toHaveLength(0);
  });

  it("reports an entry main refuses to register", async () => {
    api.openRepositoryFolder.mockResolvedValueOnce({
      ok: false,
      reason: "not-registered",
    });
    api.confirmRepositoryAdmission.mockResolvedValueOnce({
      ok: false,
      reason: "refused",
    });

    await openFolder();

    expect(api.openRepositoryFolder).toHaveBeenCalledTimes(1);
    expect(banners()).toHaveLength(1);
    expect(banners()[0].payload).toMatchObject({
      status: "warning",
      message: "repositories.showInFolder.failed",
    });
  });

  it("reports a failed request", async () => {
    api.openRepositoryFolder.mockRejectedValueOnce(new Error("ipc"));

    await openFolder();

    expect(banners()).toHaveLength(1);
  });
});

describe("RepositoriesLocalActionsConnected — missing local copy", () => {
  it("marks the entry missing by its list key and keeps it", async () => {
    api.checkRepositoryExists.mockResolvedValueOnce(false);
    renderActions();

    await act(() => harness.onOpen!(REPO));

    expect(harness.dispatched).toContainEqual(
      setRepositoriesMissing({ missingKeys: [REPO_KEY], foundKeys: [] })
    );
    expect(banners()).toHaveLength(1);
    expect(banners()[0].payload).toMatchObject({
      status: "warning",
      message: "repositories.localCopyMissing",
    });
  });
});

describe("RepositoriesLocalActionsConnected — header layout", () => {
  it("gives the header search a minimum width so it cannot collapse beside the New repository button", () => {
    renderActions();

    expect(harness.searchCss).toMatchObject({
      flex: 1,
      minWidth: spacing(40),
    });
  });
});

describe("RepositoriesLocalActionsConnected — header count badge", () => {
  it("counts only clones whose folder exists", () => {
    const missing = {
      ...REPO,
      repositoryPath: "/repos/gone",
      isMissing: true,
    } as SliceRepository;
    render(
      <RepositoriesLocalActionsConnected
        pageTitle="Local"
        filteredRepos={[REPO, missing]}
        searchValue=""
        onSearchChange={() => {}}
        onSearchClear={() => {}}
      />
    );

    expect(harness.tagLabels).toEqual(["1"]);
  });
});

describe("RepositoriesLocalActionsConnected — locate missing clone", () => {
  const PICKED_PATH = "/repos/b";
  const PICKED_KEY = hashRepositoryPath(PICKED_PATH);

  // Mount itself dispatches one lore/refreshLocal; only actions dispatched by
  // the locate call matter here.
  const locate = async () => {
    renderActions();
    harness.dispatched = [];
    await act(() => harness.onLocate!(REPO));
  };

  it("replaces the stale entry when the picked folder is the same repository", async () => {
    api.openDirectory.mockResolvedValueOnce({
      canceled: false,
      path: PICKED_PATH,
    });
    harness.loadResult = { id: REPO.id, repositoryPath: PICKED_PATH };

    await locate();

    expect(api.openDirectory).toHaveBeenCalledWith(
      "existing-repository",
      "/repos"
    );
    expect(harness.dispatched).toContainEqual(removeRepository(REPO_KEY));
    expect(banners()).toHaveLength(1);
    expect(banners()[0].payload).toMatchObject({
      status: "success",
      message: "repositories.missing.relinked",
    });
  });

  it("does not remove the entry the load relinked in place when the picked path canonicalizes to the stale path", async () => {
    // E.g. picking the stale folder through a symlinked spelling: the raw
    // dialog path differs, but the load stores it under the stale entry's key.
    api.openDirectory.mockResolvedValueOnce({
      canceled: false,
      path: "/repos/a-via-symlink",
    });
    harness.loadResult = { id: REPO.id, repositoryPath: REPO.repositoryPath };

    await locate();

    expect(harness.dispatched.filter(removeRepository.match)).toHaveLength(0);
    expect(banners()[0].payload).toMatchObject({
      status: "success",
      message: "repositories.missing.relinked",
    });
  });

  it("warns and keeps the stale entry when the picked folder is a different repository", async () => {
    api.openDirectory.mockResolvedValueOnce({
      canceled: false,
      path: PICKED_PATH,
    });
    harness.loadResult = { id: "other-repo", repositoryPath: PICKED_PATH };

    await locate();

    expect(harness.dispatched).not.toContainEqual(removeRepository(REPO_KEY));
    // The load added the mismatched folder's entry; it must not stay.
    expect(harness.dispatched).toContainEqual(removeRepository(PICKED_KEY));
    expect(banners()).toHaveLength(1);
    expect(banners()[0].payload).toMatchObject({
      status: "warning",
      message: "repositories.missing.locateMismatch",
    });
  });

  it("evicts a mismatched folder by the canonical path the load stored, not the raw pick", async () => {
    const canonicalPath = "/private/repos/b";
    api.openDirectory.mockResolvedValueOnce({
      canceled: false,
      path: PICKED_PATH,
    });
    harness.loadResult = { id: "other-repo", repositoryPath: canonicalPath };

    await locate();

    expect(harness.dispatched).toContainEqual(
      removeRepository(hashRepositoryPath(canonicalPath))
    );
    expect(harness.dispatched).not.toContainEqual(removeRepository(PICKED_KEY));
  });

  it("keeps a mismatched folder's entry when it was already listed", async () => {
    api.openDirectory.mockResolvedValueOnce({
      canceled: false,
      path: PICKED_PATH,
    });
    harness.state.repositories.list[PICKED_KEY] = { id: "other-repo" };
    harness.loadResult = { id: "other-repo", repositoryPath: PICKED_PATH };

    await locate();

    expect(harness.dispatched).not.toContainEqual(removeRepository(PICKED_KEY));
    expect(banners()[0].payload).toMatchObject({
      message: "repositories.missing.locateMismatch",
    });
  });

  it("does nothing when the picker is cancelled", async () => {
    api.openDirectory.mockResolvedValueOnce({ canceled: true });

    await locate();

    expect(harness.dispatched).toHaveLength(0);
  });

  it("re-checks the disk when the original path is picked again", async () => {
    api.openDirectory.mockResolvedValueOnce({
      canceled: false,
      path: REPO.repositoryPath,
    });

    await locate();

    expect(harness.dispatched).toEqual([{ type: "lore/refreshLocal" }]);
  });

  it("reports a folder that fails to load", async () => {
    api.openDirectory.mockResolvedValueOnce({
      canceled: false,
      path: PICKED_PATH,
    });
    harness.loadRejection = { name: "Error", message: "not a repository" };

    await locate();

    expect(banners()).toHaveLength(1);
    expect(banners()[0].payload).toMatchObject({
      status: "warning",
      message: "repositories.missing.locateFailed",
    });
  });
});

describe("RepositoriesLocalActionsConnected — remove missing entry", () => {
  // Mount itself dispatches one lore/refreshLocal; only actions dispatched by
  // the remove call matter here.
  const remove = async () => {
    renderActions();
    harness.dispatched = [];
    await act(() => harness.onRemove!(REPO));
  };

  it("asks for confirmation with the shared critical dialog", async () => {
    await remove();

    const dialogs = harness.dispatched.filter(
      (action) => action.type === "confirmationDialog"
    );
    expect(dialogs).toHaveLength(1);
    expect(dialogs[0]).toMatchObject({
      args: {
        title: "repositories.remove.title",
        confirmButtonText: "repositories.remove.submit",
        confirmButtonVariant: "critical",
      },
    });
  });

  it("removes the entry by its list key when confirmed", async () => {
    await remove();

    expect(harness.dispatched).toContainEqual(removeRepository(REPO_KEY));
  });

  it("keeps the entry when the dialog is cancelled", async () => {
    harness.confirmResponse = "cancel";

    await remove();

    expect(harness.dispatched.filter(removeRepository.match)).toHaveLength(0);
  });
});

describe("RepositoriesLocalActionsConnected — opening a repository", () => {
  it("shows a banner with the error when the load rejects", async () => {
    // .unwrap() rejects with a SerializedError, not an Error instance.
    await openRepoRejectingWith({
      name: "Error",
      message: "No authentication configured on server",
    });

    expect(banners()).toHaveLength(1);
    expect(banners()[0].payload).toMatchObject({
      id: `open-repository-failed-${REPO.repositoryPath}`,
      status: "critical",
      message: "repositories.openFailed",
    });
  });

  it("explains a missing .lore folder instead of the raw error", async () => {
    await openRepoRejectingWith({
      name: "Error",
      message: `Error invoking remote method 'lore:invoke': Error: authLoginInteractive: not a repository: ${REPO.repositoryPath}`,
    });

    expect(banners()[0].payload).toMatchObject({
      id: `open-repository-failed-${REPO.repositoryPath}`,
      status: "critical",
      message: "repositories.openFailedMetadataMissing",
    });
  });

  it("shows no banner when the load was superseded", async () => {
    await openRepoRejectingWith("superseded");

    expect(banners()).toHaveLength(0);
  });

  it("shows no banner when the load was aborted", async () => {
    await openRepoRejectingWith({ name: "AbortError", message: "Aborted" });

    expect(banners()).toHaveLength(0);
  });
});
