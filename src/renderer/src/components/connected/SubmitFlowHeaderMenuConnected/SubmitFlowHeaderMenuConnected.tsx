// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  ArrowTurnUpLeftIcon,
  EDSProvider,
  EllipsisHorizontalIcon,
  FileMinusIcon,
  highDensityThemeClass,
  IconButton,
  Menu,
  MenuItem,
  MenuSection,
  Text,
} from "@epicgames/eds-react";
import {
  confirmationDialog,
  ConfirmationDialogResponse,
} from "@renderer/state/actions/confirmationDialog";
import { loreFileReset } from "@renderer/state/actions/loreFileReset";
import { loreFileUnstage } from "@renderer/state/actions/loreFileUnstage";
import { useAppDispatch, useAppSelector } from "@renderer/state/hooks";
import {
  lastLoadedRepositoryBranchNameSelector,
  lastLoadedRepositoryIdSelector,
  lastLoadedRepositoryRepositoryPathSelector,
  lastLoadedRepositoryStatusFilesSelector,
} from "@renderer/state/selectors/lastLoadedRepositorySelector";
import { spacing } from "@renderer/theme/spacing";
import { criticalDialogTextStyle } from "@renderer/theme/styles";
import { STABLE_EMPTY_OBJECT } from "@renderer/utils/stableReferences";
import { readStagingLocks } from "@renderer/utils/stagingLocks";
import { getStatusFilesSummary } from "@renderer/utils/statusFilesSummary";
import { buildFileBrowserUrl } from "@renderer/utils/urlHelpers";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "react-redux";
import { push } from "redux-first-history";

import type { RootState } from "@renderer/state/store";
import type { CssProps } from "@renderer/theme/styles";

const menuStyle: CssProps = {
  minWidth: "240px",
};

const iconStyle: CssProps = {
  width: "12px !important",
  height: "12px !important",
  margin: spacing(0, 0.75),
};

const menuItemStyle: CssProps = {
  "& > div": {
    display: "flex",
    alignItems: "center",
  },
};

export const SubmitFlowHeaderMenuConnected = () => {
  const { t } = useTranslation();
  const dispatch = useAppDispatch();
  const repositoryId = useAppSelector(lastLoadedRepositoryIdSelector);
  const repositoryPath = useAppSelector(
    lastLoadedRepositoryRepositoryPathSelector
  );
  const statusFiles = useAppSelector(lastLoadedRepositoryStatusFilesSelector);
  const summary = useMemo(
    () => (statusFiles ? getStatusFilesSummary(statusFiles) : null),
    [statusFiles]
  );
  const branchName = useAppSelector(lastLoadedRepositoryBranchNameSelector);
  const optimisticStaging = useAppSelector(
    (state) =>
      state.submitFlow.optimisticStaging[repositoryId ?? ""] ??
      STABLE_EMPTY_OBJECT
  );
  // An unstage mid-commit never reaches the commit, which commits whatever the
  // SDK already has staged, so it is locked until the commit settles.
  const isCommitting = useAppSelector((state) => state.revisions.isCommitting);

  const allCount = summary?.nonConflictCount ?? 0;
  // Overrides are few, so correct the cached count instead of rescanning.
  const stagedCount = useMemo(() => {
    if (!summary) return 0;
    let count = summary.stagedNonConflictCount;
    for (const path in optimisticStaging) {
      const first = summary.byPath[path];
      if (!first) continue;
      const entries = summary.duplicatesByPath[path]
        ? [first, ...summary.duplicatesByPath[path]]
        : [first];
      for (const file of entries) {
        if (file.flagConflict) continue;
        const wasStaged = Boolean(file.flagStaged);
        if (optimisticStaging[path] && !wasStaged) count += 1;
        else if (!optimisticStaging[path] && wasStaged) count -= 1;
      }
    }
    return count;
  }, [summary, optimisticStaging]);

  // Built on click: the lists are only used by the actions, and building them
  // on every status read costs a pass over all changed files.
  const store = useStore<RootState>();
  const getFiles = useCallback(() => {
    const state = store.getState();
    const files = lastLoadedRepositoryStatusFilesSelector(state);
    const staging =
      state.submitFlow.optimisticStaging[repositoryId ?? ""] ??
      STABLE_EMPTY_OBJECT;
    const allFiles: string[] = [];
    const stagedFiles: string[] = [];
    const locked = readStagingLocks(repositoryPath ?? "");
    for (const file of files ?? []) {
      if (file.flagConflict) continue;
      const fullPath = `${repositoryPath ?? ""}/${file.path}`;
      allFiles.push(fullPath);
      const optimisticValue = staging[file.path];
      if (
        !locked.has(file.path) &&
        (optimisticValue !== undefined ? optimisticValue : file.flagStaged)
      ) {
        stagedFiles.push(fullPath);
      }
    }
    return { allFiles, stagedFiles };
  }, [store, repositoryId, repositoryPath]);

  const previousAllFilesLength = useRef<number>(allCount);

  useEffect(() => {
    // Navigate to file browser only when all files are reverted (count transitions from >0 to 0)
    // Don't navigate on unstage all, only on revert all
    if (
      repositoryId &&
      branchName &&
      previousAllFilesLength.current > 0 &&
      allCount === 0
    ) {
      dispatch(push(buildFileBrowserUrl(repositoryId, branchName, "")));
    }
    previousAllFilesLength.current = allCount;
  }, [allCount, dispatch, repositoryId, branchName]);

  const handleMenuAction = useCallback(
    async (key: string | number) => {
      if (!repositoryId || !repositoryPath) {
        return;
      }

      const { allFiles, stagedFiles } = getFiles();
      if (store.getState().revisions.isCommitting) return;
      if (key === "unstage-all") {
        if (stagedFiles.length === 0) return;

        try {
          await dispatch(
            loreFileUnstage({
              paths: stagedFiles,
              repositoryPath,
              repositoryId,
              showProgress: true,
            })
          ).unwrap();
        } catch (error) {
          console.error((error as Error).message ?? String(error));
        }
      } else if (key === "revert-all") {
        if (allFiles.length === 0) return;

        const dialogResult = await dispatch(
          confirmationDialog({
            title: t("filesTree.dialog.reset.title"),
            content: (
              <div>
                <Text variant="paragraphMD">
                  {t("filesTree.dialog.reset.primaryText")}
                </Text>
                <Text variant="paragraphMD" css={criticalDialogTextStyle}>
                  {t("filesTree.dialog.reset.criticalText")}
                </Text>
              </div>
            ),
            confirmButtonText: t("revert.changes"),
            confirmButtonVariant: "critical",
          })
        ).unwrap();

        if (
          dialogResult.response === ConfirmationDialogResponse.CONFIRM &&
          !store.getState().revisions.isCommitting
        ) {
          try {
            await dispatch(
              loreFileReset({
                paths: allFiles,
                repositoryPath,
                repositoryId,
                showProgress: true,
              })
            ).unwrap();
          } catch (error) {
            console.error((error as Error).message ?? String(error));
          }
        }
      }
    },
    [dispatch, repositoryId, repositoryPath, getFiles, store, t]
  );

  return (
    <EDSProvider themeClass={highDensityThemeClass}>
      <Menu
        size="sm"
        css={menuStyle}
        trigger={
          <IconButton
            icon={<EllipsisHorizontalIcon />}
            variant="ghost"
            aria-label="submit-flow-menu-trigger"
          />
        }
        onAction={handleMenuAction}
      >
        <MenuSection>
          <MenuItem
            id="revert-all"
            disabled={!allCount || isCommitting}
            icon={<ArrowTurnUpLeftIcon css={iconStyle} />}
            css={menuItemStyle}
          >
            {t("submit.revert.all")}
          </MenuItem>
          <MenuItem
            id="unstage-all"
            disabled={stagedCount <= 0 || isCommitting}
            icon={<FileMinusIcon css={iconStyle} />}
            css={menuItemStyle}
          >
            {t("submit.unstage.all")}
          </MenuItem>
        </MenuSection>
      </Menu>
    </EDSProvider>
  );
};
