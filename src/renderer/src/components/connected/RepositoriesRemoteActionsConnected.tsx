// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { SearchInput } from "@epicgames/eds-react";
import { CloneRepositoryModalConnected } from "@renderer/components/connected/CloneRepositoryModalConnected";
import { CreateRepositoryFormConnected } from "@renderer/components/connected/CreateRepositoryFormConnected";
import { NewRepositoryDropdownConnected } from "@renderer/components/connected/NewRepositoryDropdownConnected";
import { RepositoriesRemoteHeaderConnected } from "@renderer/components/connected/RepositoriesRemoteHeaderConnected";
import { LoadingProgressBar } from "@renderer/components/LoadingProgressBar";
import { RepositoriesTable } from "@renderer/components/RepositoriesTable";
import { useFocusOnClear } from "@renderer/hooks/useFocusOnClear";
import {
  mainHeaderActionsStyle,
  mainHeaderSearchInputStyle,
  mainHeaderStyle,
  tableContainerStyle,
} from "@renderer/pages/repositoriesShared";
import { useAppDispatch } from "@renderer/state/hooks";
import { type SliceRepository } from "@renderer/state/slices/repositoriesSlice";
import { spacing } from "@renderer/theme/spacing";
import config from "@shared/config";
import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { push } from "redux-first-history";

const loadingBarStyle = {
  padding: spacing(0, 4, 0, 2),
};

interface Props {
  pageTitle: string;
  filteredRepos: SliceRepository[];
  isLoading: boolean;
  hasCachedRepos?: boolean;
  serverUrl: string | undefined;
  onCreated: () => void;
  emptyTitle?: string;
  searchValue: string;
  onSearchChange: (value: string) => void;
  onSearchClear: () => void;
}

export function RepositoriesRemoteActionsConnected({
  pageTitle,
  filteredRepos,
  isLoading,
  hasCachedRepos = false,
  serverUrl,
  onCreated,
  emptyTitle,
  searchValue,
  onSearchChange,
  onSearchClear,
}: Props) {
  const { t } = useTranslation();
  const dispatch = useAppDispatch();
  const { inputProps: searchInputProps, handleClear: handleSearchClear } =
    useFocusOnClear(onSearchClear);

  const [cloneTarget, setCloneTarget] = useState<SliceRepository | true | null>(
    null
  );
  const [isCreateOpen, setIsCreateOpen] = useState(false);

  const handleClone = useCallback(() => setCloneTarget(true), []);
  const handleCloseClone = useCallback(() => setCloneTarget(null), []);
  const handleRowClone = useCallback(
    (repo: SliceRepository) => setCloneTarget(repo),
    []
  );
  const handleCreateNew = useCallback(() => setIsCreateOpen(true), []);
  const handleCreateClose = useCallback(() => setIsCreateOpen(false), []);
  const handleImported = useCallback(
    () => dispatch(push(config.paths.frontend.repositoriesLocal)),
    [dispatch]
  );

  return (
    <>
      <div css={mainHeaderStyle}>
        <RepositoriesRemoteHeaderConnected
          pageTitle={pageTitle}
          repoCount={filteredRepos.length}
          serverUrl={serverUrl}
        />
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
            onImported={handleImported}
          />
        </div>
      </div>
      <div css={tableContainerStyle}>
        <RepositoriesTable
          repos={filteredRepos}
          reposLoading={isLoading && !hasCachedRepos}
          emptyTitle={emptyTitle ?? t("remoteRepositories.empty")}
          showServerColumn={false}
          showCloneCount
          onClone={handleRowClone}
          favoriteScope={serverUrl ? { serverUrl } : undefined}
        />
      </div>
      {isLoading && (
        <LoadingProgressBar
          ariaLabel="Loading repositories"
          wrapperCss={loadingBarStyle}
        />
      )}
      <CloneRepositoryModalConnected
        isOpen={cloneTarget !== null}
        onClose={handleCloseClone}
        repo={cloneTarget !== true ? cloneTarget : undefined}
      />
      {isCreateOpen ? (
        <CreateRepositoryFormConnected
          onClose={handleCreateClose}
          onCreated={onCreated}
          serverUrl={serverUrl}
        />
      ) : null}
    </>
  );
}
