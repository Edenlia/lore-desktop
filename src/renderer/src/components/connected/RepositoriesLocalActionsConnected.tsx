// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  ArrowsRotateRightIcon,
  Button,
  Chip,
  ProgressIndicator,
  SearchInput,
  Tag,
  Text,
  Tooltip,
} from "@epicgames/eds-react";
import { CloneRepositoryModalConnected } from "@renderer/components/connected/CloneRepositoryModalConnected";
import { CreateRepositoryFormConnected } from "@renderer/components/connected/CreateRepositoryFormConnected";
import { DeleteRepositoryDialogConnected } from "@renderer/components/connected/DeleteRepositoryDialogConnected";
import { LoadingProgressBar } from "@renderer/components/LoadingProgressBar";
import { RepositoriesTable } from "@renderer/components/RepositoriesTable";
import { useFocusOnClear } from "@renderer/hooks/useFocusOnClear";
import { CenteredContentLayout } from "@renderer/layouts/CenteredContentLayout";
import {
  layoutStyle,
  mainHeaderActionsStyle,
  mainHeaderSearchInputStyle,
  mainHeaderStyle,
  mainStyle,
  tableContainerStyle,
} from "@renderer/pages/repositoriesShared";
import {
  confirmationDialog,
  ConfirmationDialogResponse,
} from "@renderer/state/actions/confirmationDialog";
import {
  loreLoadRepository,
  openRepositoryOperation,
} from "@renderer/state/actions/loreLoadRepository";
import { loreRefreshLocalRepositories } from "@renderer/state/actions/loreRefreshLocalRepositories";
import {
  useAppDispatch,
  useAppSelector,
  useAppStore,
} from "@renderer/state/hooks";
import { addAlertBanner } from "@renderer/state/slices/alertBannersSlice";
import {
  getRepositoryEntryKey,
  removeRepository,
  setRepositoriesMissing,
  type SliceRepository,
} from "@renderer/state/slices/repositoriesSlice";
import { spacing } from "@renderer/theme/spacing";
import {
  alignedItemsWithSpacingStyle,
  pageTitleStyle,
  type CssProps,
} from "@renderer/theme/styles";
import { isCancellation } from "@renderer/utils/awaitLoreInvoke";
import { hashRepositoryPath } from "@renderer/utils/hashRepositoryPath";
import { runtimeSettings } from "@renderer/utils/runtimeSettings";
import {
  refusalMessageKey,
  runWithRepositoryAdmission,
} from "@renderer/utils/runWithRepositoryAdmission";
import config from "@shared/config";
import {
  getErrorMessage,
  isMissingRepositoryMetadataError,
  isUefnUnsupportedError,
} from "@shared/loreErrors";
import { use, useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { generatePath } from "react-router-dom";
import { push } from "redux-first-history";

import { NewRepositoryDropdownConnected } from "./NewRepositoryDropdownConnected";

// Success banners auto-dismiss (same cadence as merge/import); warnings stay.
const RELINKED_DISMISS_MS = 5000;

const loadingBarStyle: CssProps = {
  padding: spacing(0, 4, 0, 2),
};

const filterRowStyle: CssProps = {
  display: "flex",
  alignItems: "center",
  gap: spacing(),
  padding: spacing(2, 2, 0, 2),
};

interface Props {
  pageTitle: string;
  filteredRepos: SliceRepository[];
  emptyTitle?: string;
  repoFilterName?: string | null;
  onClearRepoFilter?: () => void;
  searchValue: string;
  onSearchChange: (value: string) => void;
  onSearchClear: () => void;
}

export function RepositoriesLocalActionsConnected({
  pageTitle,
  filteredRepos,
  emptyTitle,
  repoFilterName,
  onClearRepoFilter,
  searchValue,
  onSearchChange,
  onSearchClear,
}: Props) {
  const { t } = useTranslation();
  const dispatch = useAppDispatch();
  const store = useAppStore();
  const { token } = use(runtimeSettings);
  const lastUsedLocation = useAppSelector(
    (state) => state.global.lastUsedRepositoryLocation
  );

  const { inputProps: searchInputProps, handleClear: handleSearchClear } =
    useFocusOnClear(onSearchClear);

  const [isCloneOpen, setIsCloneOpen] = useState(false);
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [isOpeningRepo, setIsOpeningRepo] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<SliceRepository | null>(
    null
  );
  const [recloneTarget, setRecloneTarget] = useState<SliceRepository | null>(
    null
  );
  // Missing clones stay listed but don't count: the badge reflects what
  // actually exists on disk, matching the clone counters.
  const availableCount = useMemo(
    () => filteredRepos.filter((repo) => !repo.isMissing).length,
    [filteredRepos]
  );

  const handleRefresh = useCallback(async () => {
    setIsRefreshing(true);
    try {
      await dispatch(loreRefreshLocalRepositories()).unwrap();
    } finally {
      setIsRefreshing(false);
    }
  }, [dispatch]);

  // Reconcile missing flags on mount and on window focus — folders are touched
  // in Finder/Explorer, so focus catches it when the user switches back.
  useEffect(() => {
    const refresh = () => dispatch(loreRefreshLocalRepositories());
    refresh();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [dispatch]);

  const handleClone = useCallback(() => setIsCloneOpen(true), []);
  const handleCloseClone = useCallback(() => {
    setIsCloneOpen(false);
    setRecloneTarget(null);
  }, []);
  const handleCreateNew = useCallback(() => setIsCreateOpen(true), []);
  const handleCreateClose = useCallback(() => setIsCreateOpen(false), []);
  const handleDelete = useCallback(
    (repo: SliceRepository) => setDeleteTarget(repo),
    []
  );
  const handleDeleteClose = useCallback(() => setDeleteTarget(null), []);
  const handleOpenFolder = useCallback(
    async (repo: SliceRepository) => {
      let error: string | null = null;
      try {
        const result = await runWithRepositoryAdmission(repo, (key) =>
          window.api.openRepositoryFolder(key)
        );
        const messageKey = result.ok ? null : refusalMessageKey(result.reason);
        error = messageKey && t(messageKey);
      } catch (err) {
        error = getErrorMessage(err) || String(err);
      }
      if (!error) return;
      dispatch(
        addAlertBanner({
          id: `open-folder-failed-${getRepositoryEntryKey(repo)}`,
          status: "warning",
          message: t("repositories.showInFolder.failed", {
            name: repo.repositoryName,
            error,
          }),
        })
      );
    },
    [dispatch, t]
  );

  const handleOpenRepo = useCallback(
    async (repo: SliceRepository) => {
      setIsOpeningRepo(true);
      // A folder deleted/renamed while the app was closed: mark the entry
      // missing and explain, instead of silently failing inside the SDK.
      const exists = await window.api.checkRepositoryExists(
        repo.repositoryPath
      );
      if (!exists) {
        dispatch(
          setRepositoriesMissing({
            missingKeys: [getRepositoryEntryKey(repo)],
            foundKeys: [],
          })
        );
        dispatch(
          addAlertBanner({
            id: `local-copy-missing-${repo.repositoryPath}`,
            status: "warning",
            message: t("repositories.localCopyMissing", {
              path: repo.repositoryPath,
            }),
          })
        );
        setIsOpeningRepo(false);
        return;
      }
      try {
        const loaded = await dispatch(
          loreLoadRepository({
            path: repo.repositoryPath,
            authToken: token,
            forceCheckAuth: true,
            operation: openRepositoryOperation("user"),
          })
        ).unwrap();
        dispatch(
          push(
            generatePath(config.paths.frontend.repositoryFilesBrowser, {
              repositoryId: loaded.id,
              hashOrBranch: loaded.statusRevision.branchName,
              "*": "",
            })
          )
        );
      } catch (error) {
        setIsOpeningRepo(false);
        // UEFN repos get their own dialog via middleware.
        const message = getErrorMessage(error);
        if (isCancellation(error) || isUefnUnsupportedError(message)) {
          return;
        }
        dispatch(
          addAlertBanner({
            id: `open-repository-failed-${repo.repositoryPath}`,
            status: "critical",
            message: isMissingRepositoryMetadataError(message)
              ? t("repositories.openFailedMetadataMissing", {
                  name: repo.repositoryName,
                })
              : message
                ? t("repositories.openFailed", {
                    name: repo.repositoryName,
                    error: message,
                  })
                : t("repositories.openFailedUnknown", {
                    name: repo.repositoryName,
                  }),
          })
        );
      }
    },
    [dispatch, t, token]
  );

  // Relinks a missing clone: a non-activating load validates the picked folder
  // (and admits it in main), then the stale entry is dropped on an id match.
  const handleLocate = useCallback(
    async (repo: SliceRepository) => {
      const defaultPath =
        lastUsedLocation || (await window.api.getDefaultRepositoryLocation());
      const result = await window.api.openDirectory(
        "existing-repository",
        defaultPath
      );
      if (result.canceled || !result.path) return;
      const staleKey = getRepositoryEntryKey(repo);
      if (hashRepositoryPath(result.path) === staleKey) {
        // Original path picked — if the folder is back, the refresh unflags it.
        dispatch(loreRefreshLocalRepositories());
        return;
      }
      // Pre-load snapshot: tells whether the picked entry existed before, so a
      // mismatch only evicts an entry the load itself added.
      const preLoadList = store.getState().repositories.list;
      try {
        const loaded = await dispatch(
          loreLoadRepository({
            path: result.path,
            authToken: token,
            forceCheckAuth: true,
            showProgress: true,
            activate: false,
            operation: openRepositoryOperation("user", false),
          })
        ).unwrap();
        // The load canonicalizes the dialog path (symlinks, casing) before
        // storing, so the raw path's hash can name a key that was never used.
        const loadedKey = hashRepositoryPath(loaded.repositoryPath);
        if (loaded.id !== repo.id) {
          if (!preLoadList[loadedKey]) {
            dispatch(removeRepository(loadedKey));
          }
          dispatch(
            addAlertBanner({
              id: `locate-mismatch-${repo.repositoryPath}`,
              status: "warning",
              message: t("repositories.missing.locateMismatch", {
                name: repo.repositoryName,
              }),
            })
          );
          return;
        }
        // Same key = the pick canonicalized to the stale entry's own path; the
        // load relinked it in place and removing it would delete that entry.
        if (loadedKey !== staleKey) {
          dispatch(removeRepository(staleKey));
        }
        dispatch(
          addAlertBanner({
            id: `locate-relinked-${repo.repositoryPath}`,
            status: "success",
            message: t("repositories.missing.relinked", {
              name: repo.repositoryName,
              path: loaded.repositoryPath,
            }),
            autoDismissMs: RELINKED_DISMISS_MS,
          })
        );
      } catch (error) {
        if (isCancellation(error)) return;
        const message = getErrorMessage(error);
        dispatch(
          addAlertBanner({
            id: `locate-failed-${repo.repositoryPath}`,
            status: "warning",
            message: t("repositories.missing.locateFailed", {
              name: repo.repositoryName,
              error: message || String(error),
            }),
          })
        );
      }
    },
    [dispatch, store, t, token, lastUsedLocation]
  );

  const handleReclone = useCallback(
    (repo: SliceRepository) => setRecloneTarget(repo),
    []
  );
  // Removes a missing clone's list entry; no folder is left to delete, so
  // the confirmation only exists to catch misclicks.
  const handleRemove = useCallback(
    async (repo: SliceRepository) => {
      const { response } = await dispatch(
        confirmationDialog({
          title: t("repositories.remove.title", {
            repoName: repo.repositoryName,
          }),
          content: (
            <Text variant="paragraphSM">
              {t("repositories.remove.message", {
                repoName: repo.repositoryName,
              })}
            </Text>
          ),
          confirmButtonText: t("repositories.remove.submit"),
          confirmButtonVariant: "critical",
        })
      ).unwrap();
      if (response !== ConfirmationDialogResponse.CONFIRM) return;
      dispatch(removeRepository(getRepositoryEntryKey(repo)));
    },
    [dispatch, t]
  );

  if (isOpeningRepo) {
    return (
      <div css={mainStyle}>
        <CenteredContentLayout rootCss={layoutStyle}>
          <ProgressIndicator label={t("repository.loading")} />
        </CenteredContentLayout>
      </div>
    );
  }

  return (
    <div css={mainStyle}>
      <div css={mainHeaderStyle}>
        <div css={alignedItemsWithSpacingStyle}>
          <Text variant="headingMD" css={pageTitleStyle}>
            {pageTitle}
          </Text>
          {availableCount > 0 && <Tag label={String(availableCount)} />}
          <Tooltip label={t("repositories.reloadButtonTooltip")}>
            <Button
              aria-label={t("repositories.reloadButtonTooltip")}
              variant="ghost"
              size="md"
              icon={<ArrowsRotateRightIcon />}
              onClick={handleRefresh}
            />
          </Tooltip>
        </div>
        <SearchInput
          variant="lowEmphasis"
          size="sm"
          label={t("repositories.search.placeholder")}
          clearLabel={t("repositories.search.clear")}
          value={searchValue}
          onChange={onSearchChange}
          onClear={handleSearchClear}
          inputProps={searchInputProps}
          css={mainHeaderSearchInputStyle}
        />
        <div css={mainHeaderActionsStyle}>
          <NewRepositoryDropdownConnected
            onCreateNew={handleCreateNew}
            onClone={handleClone}
          />
        </div>
      </div>
      {repoFilterName && (
        <div css={filterRowStyle}>
          <Text variant="paragraphSM">
            {t("repositories.filter.filteredBy")}
          </Text>
          <Chip
            label={repoFilterName}
            onRemove={onClearRepoFilter}
            removeLabel={`clear-repo-filter-${repoFilterName}`}
          />
        </div>
      )}
      <div css={tableContainerStyle}>
        <RepositoriesTable
          repos={filteredRepos}
          onOpen={handleOpenRepo}
          onDelete={handleDelete}
          onOpenFolder={handleOpenFolder}
          onLocate={handleLocate}
          onReclone={handleReclone}
          onRemove={handleRemove}
          favoriteScope="local"
          emptyTitle={emptyTitle}
        />
      </div>
      {isRefreshing && (
        <LoadingProgressBar
          ariaLabel="Loading repositories"
          wrapperCss={loadingBarStyle}
        />
      )}
      <CloneRepositoryModalConnected
        isOpen={isCloneOpen || recloneTarget !== null}
        onClose={handleCloseClone}
        repo={recloneTarget}
      />
      {isCreateOpen ? (
        <CreateRepositoryFormConnected onClose={handleCreateClose} />
      ) : null}
      <DeleteRepositoryDialogConnected
        repo={deleteTarget}
        onClose={handleDeleteClose}
      />
    </div>
  );
}
