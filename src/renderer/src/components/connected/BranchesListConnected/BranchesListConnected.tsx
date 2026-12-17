// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { Text, themeVars } from "@epicgames/eds-react";
import { BranchListItem } from "@renderer/components/BranchListItem";
import { BRANCH_GRID_COLUMNS } from "@renderer/components/BranchListItem/branchGridColumns";
import { openOperation } from "@renderer/observability/operation";
import { toOperationRef } from "@renderer/observability/operationRefs";
import {
  RowCommitContext,
  RowCommitItem,
} from "@renderer/observability/RowCommitItem";
import { useFirstVisible } from "@renderer/observability/useFirstVisible";
import { loreBranchListArchived } from "@renderer/state/actions/loreBranchListArchived";
import { loreBranchRestore } from "@renderer/state/actions/loreBranchRestore";
import { loreBranchSwitch } from "@renderer/state/actions/loreBranchSwitch";
import { useAppDispatch, useAppSelector } from "@renderer/state/hooks";
import {
  branchListRefreshOutcome,
  dispatchBranchListRefresh,
  branchListRefreshRule,
} from "@renderer/state/middlewares/branchListRefreshRules";
import { branchFilterSelector } from "@renderer/state/selectors/branchFilterSelector";
import { lastLoadedRepositoryFilteredBranchesSelector } from "@renderer/state/selectors/lastLoadedRepositoryCombinedBranches";
import { lastLoadedRepositoryCurrentBranchHasStagedFilesSelector } from "@renderer/state/selectors/lastLoadedRepositoryCurrentBranchHasStagedFilesSelector";
import { lastLoadedRepositoryHasConflictsSelector } from "@renderer/state/selectors/lastLoadedRepositoryHasConflictsSelector";
import {
  lastLoadedRepositoryDefaultBranchIdSelector,
  lastLoadedRepositoryDefaultBranchNameSelector,
  lastLoadedRepositoryIdSelector,
  lastLoadedRepositoryIsLocalOnlySelector,
  lastLoadedRepositoryLocalIdentitySelector,
  lastLoadedRepositoryRepositoryPathSelector,
} from "@renderer/state/selectors/lastLoadedRepositorySelector";
import { spacing } from "@renderer/theme/spacing";
import { isCancellation } from "@renderer/utils/awaitLoreInvoke";
import { filterBranchesByName } from "@renderer/utils/filterBranchesByName";
import { isDefaultBranch } from "@renderer/utils/sortBranchList";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Virtualizer } from "virtua";

import type { LoreBranchListEntryEventData } from "@lore-vcs/sdk/types/events";
import type { OperationHandle } from "@renderer/observability/operation";
import type { CssProps } from "@renderer/theme/styles";
import type { RefObject } from "react";

const BRANCHES_LIST_ROW_SIZE = 32;

const branchesListWrapperStyle: CssProps = {
  display: "flex",
  position: "relative",
  flexDirection: "column",
  margin: spacing(2, 2),
};
const branchContentWrapperStyle: CssProps = {
  height: "100%",
  background: themeVars.color.background.fill.faint,
  borderRadius: spacing(3),
};
const branchesListGridStyle: CssProps = {
  position: "relative",
  display: "grid",
  width: "100%",
  gridAutoRows: `minmax(${BRANCHES_LIST_ROW_SIZE}px, auto)`,
  gridAutoFlow: "row",
  gridTemplateColumns: "1fr",
  whiteSpace: "pre-wrap",
  overflowWrap: "anywhere",
  alignItems: "center",
  overflow: "hidden",
};
const branchesLoadingStyle: CssProps = {
  padding: spacing(4, 2),
  textAlign: "center",
};
const branchHeaderCellStyle: CssProps = {
  padding: spacing(1, 2),
};

const branchHeaderRowStyle: CssProps = {
  display: "grid",
  gridTemplateColumns: BRANCH_GRID_COLUMNS,
  gridAutoRows: `${BRANCHES_LIST_ROW_SIZE}px`,
  alignItems: "center",
  position: "relative",
  width: "100%",
};

export interface IBranchesListProps {
  scrollElement?: HTMLDivElement | null;
  marginRef?: RefObject<HTMLDivElement | null>;
  currentBranch: LoreBranchListEntryEventData | null;
  searchQuery?: string;
  // Already name-filtered by the page; saves a second pass over the list.
  searchedBranches?: LoreBranchListEntryEventData[];
}

// Memoised so keystrokes in the page's search input do not rebuild every row.
export const BranchesListConnected = memo(function BranchesListConnected({
  scrollElement,
  marginRef,
  currentBranch,
  searchQuery = "",
  searchedBranches,
}: IBranchesListProps) {
  const { t } = useTranslation();
  const dispatch = useAppDispatch();
  const repositoryId = useAppSelector(lastLoadedRepositoryIdSelector);
  const repositoryPath = useAppSelector(
    lastLoadedRepositoryRepositoryPathSelector
  );
  const isLocalOnly = useAppSelector(lastLoadedRepositoryIsLocalOnlySelector);
  const localIdentity = useAppSelector(
    lastLoadedRepositoryLocalIdentitySelector
  );
  const allBranches = useAppSelector(
    lastLoadedRepositoryFilteredBranchesSelector
  );
  const archiving = useAppSelector((state) =>
    repositoryId ? state.branches.archivingBranches?.[repositoryId] : undefined
  );
  // An archived branch stays in the slice until the follow-up refetch prunes
  // it; hide it now rather than leave an actionable row for that long.
  const branches = useMemo(() => {
    const named =
      searchedBranches ?? filterBranchesByName(allBranches, searchQuery);
    return archiving
      ? named.filter((branch) => archiving[branch.name]?.status !== "archived")
      : named;
  }, [allBranches, archiving, searchQuery, searchedBranches]);
  const defaultBranchId = useAppSelector(
    lastLoadedRepositoryDefaultBranchIdSelector
  );
  const defaultBranchName = useAppSelector(
    lastLoadedRepositoryDefaultBranchNameSelector
  );

  const showsArchived = useAppSelector(
    (state) => branchFilterSelector(state).archived
  );

  const scrollRef = useRef<HTMLDivElement>(null);
  scrollRef.current = scrollElement ?? null;

  const margin = marginRef?.current?.getBoundingClientRect().height ?? 0;

  const [listOperation, setListOperation] = useState<OperationHandle>();
  const [landedOperation, setLandedOperation] = useState<OperationHandle>();
  const [rowsRenderedFor, setRowsRenderedFor] = useState<OperationHandle>();
  // Rows mounted before the result landed show stale data; the new callback
  // identity makes every mounted row report again once it has.
  const onRowCommit = useMemo(
    () =>
      landedOperation ? () => setRowsRenderedFor(landedOperation) : undefined,
    [landedOperation]
  );
  const [settledListKey, setSettledListKey] = useState<string>();
  const listKey =
    repositoryId && repositoryPath ? `${repositoryId}\n${repositoryPath}` : "";
  const isRefreshing = !!listKey && settledListKey !== listKey;
  const resultLanded = !!listOperation && landedOperation === listOperation;
  useFirstVisible(
    listOperation,
    resultLanded && (rowsRenderedFor === listOperation || branches.length === 0)
  );

  useEffect(() => {
    if (!repositoryId || !repositoryPath) return;

    const operation = openOperation("branchesList", "user");
    setListOperation(operation);
    let superseded = false;
    void Promise.resolve(
      dispatchBranchListRefresh(
        dispatch,
        { id: repositoryId, repositoryPath },
        branchListRefreshRule("view"),
        {
          showProgress: true,
          operation: toOperationRef(operation),
          onBranchesPage: true,
        }
      )
    ).then(
      (finals) => {
        if (!superseded) setSettledListKey(listKey);
        const outcome = branchListRefreshOutcome(finals);
        if (outcome !== "ok") {
          operation.settle(outcome);
          return;
        }
        setLandedOperation(operation);
        operation.settleWhenVisible("ok");
      },
      () => {
        if (!superseded) setSettledListKey(listKey);
        operation.settle("error");
      }
    );
    return () => {
      superseded = true;
    };
  }, [dispatch, listKey, repositoryId, repositoryPath]);

  useEffect(() => {
    if (!showsArchived || !repositoryId || !repositoryPath) return;
    // Throttled in loreQueue, so toggling the chip repeatedly stays cheap.
    dispatch(loreBranchListArchived({ repositoryId, path: repositoryPath }));
  }, [dispatch, repositoryId, repositoryPath, showsArchived]);

  const currentBranchHasStagedFiles = useAppSelector(
    lastLoadedRepositoryCurrentBranchHasStagedFilesSelector
  );
  const hasConflicts = useAppSelector(lastLoadedRepositoryHasConflictsSelector);
  const isSwitchingBranch = useAppSelector(
    (state) => state.branches.isSwitchingBranch
  );

  const handleBranchDoubleClick = useCallback(
    async (branchName: string, isCurrent: boolean) => {
      if (
        isCurrent ||
        !repositoryId ||
        !repositoryPath ||
        isSwitchingBranch ||
        hasConflicts
      ) {
        return;
      }

      const operation = openOperation("switchBranch", "user");
      try {
        await dispatch(
          loreBranchSwitch({
            repositoryId,
            repositoryPath,
            branch: branchName,
            showProgress: true,
            operation: toOperationRef(operation),
          })
        ).unwrap();
        operation.settle("ok");
      } catch (error) {
        operation.settle(isCancellation(error) ? "cancelled" : "error");
        console.error((error as Error).message ?? String(error));
      }
    },
    [dispatch, hasConflicts, isSwitchingBranch, repositoryId, repositoryPath]
  );

  const restoringIds = useRef<Record<string, true>>(Object.create(null));
  const handleRestore = useCallback(
    async (branchId: string) => {
      if (!repositoryId || !repositoryPath || restoringIds.current[branchId]) {
        return;
      }
      restoringIds.current[branchId] = true;
      try {
        await dispatch(
          loreBranchRestore({ repositoryId, repositoryPath, branchId })
        ).unwrap();
      } catch (error) {
        console.error((error as Error).message ?? String(error));
      } finally {
        delete restoringIds.current[branchId];
      }
    },
    [dispatch, repositoryId, repositoryPath]
  );

  return (
    <div css={branchesListWrapperStyle}>
      <div css={branchHeaderRowStyle}>
        <Text variant="listMD" color="secondary" css={branchHeaderCellStyle}>
          {t("branches.header.branch")}
        </Text>
        <Text variant="listMD" color="secondary" css={branchHeaderCellStyle}>
          {t("branches.header.user")}
        </Text>
        <Text variant="listMD" color="secondary" css={branchHeaderCellStyle}>
          {t("branches.header.type")}
        </Text>
      </div>
      <div css={branchesListGridStyle}>
        <div css={branchContentWrapperStyle}>
          {isRefreshing && branches.length === 0 && (
            <div role="status" css={branchesLoadingStyle}>
              <Text variant="listMD" color="secondary">
                {t("branches.loading")}
              </Text>
            </div>
          )}
          {!isRefreshing && branches.length === 0 && !!searchQuery && (
            <div role="status" css={branchesLoadingStyle}>
              <Text variant="listMD" color="secondary">
                {t("branches.search.noResults", { query: searchQuery })}
              </Text>
            </div>
          )}
          <RowCommitContext.Provider value={onRowCommit}>
            <Virtualizer
              scrollRef={scrollRef}
              startMargin={margin}
              itemSize={BRANCHES_LIST_ROW_SIZE}
              item={RowCommitItem}
            >
              {branches.map((branch, index) => {
                const isFirst = index === 0;
                const isLast = index === branches.length - 1;
                const isSelected = branch.id === currentBranch?.id;
                const hasStagedFiles =
                  isSelected && !!currentBranchHasStagedFiles;
                const isDefault = isDefaultBranch(
                  branch,
                  defaultBranchId,
                  defaultBranchName
                );

                return (
                  <BranchListItem
                    key={`branch-${branch.id}`}
                    isFirst={isFirst}
                    isLast={isLast}
                    isCurrent={isSelected}
                    isDefault={isDefault}
                    branch={branch}
                    hasStagedFiles={hasStagedFiles}
                    isSwitchingBranch={isSwitchingBranch}
                    isArchiving={!!archiving?.[branch.name]}
                    isLocalOnly={isLocalOnly}
                    localIdentity={localIdentity}
                    onItemDoubleClick={handleBranchDoubleClick}
                    onRestore={handleRestore}
                  />
                );
              })}
            </Virtualizer>
          </RowCommitContext.Provider>
        </div>
      </div>
    </div>
  );
});
