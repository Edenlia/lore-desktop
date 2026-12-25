// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { Button, Text } from "@epicgames/eds-react";
import {
  confirmationDialog,
  ConfirmationDialogResponse,
} from "@renderer/state/actions/confirmationDialog";
import { loreBranchMergeAbort } from "@renderer/state/actions/loreBranchMergeAbort";
import { useAppDispatch, useAppSelector } from "@renderer/state/hooks";
import { lastLoadedRepositoryHasConflictsSelector } from "@renderer/state/selectors/lastLoadedRepositoryHasConflictsSelector";
import {
  lastLoadedRepositoryBranchNameSelector,
  lastLoadedRepositoryIdSelector,
  lastLoadedRepositoryRepositoryPathSelector,
} from "@renderer/state/selectors/lastLoadedRepositorySelector";
import { criticalDialogTextStyle } from "@renderer/theme/styles";
import { buildFileBrowserUrl } from "@renderer/utils/urlHelpers";
import { memo, useCallback } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "react-redux";
import { push } from "redux-first-history";

import type { RootState } from "@renderer/state/store";

export const CancelFlowButtonConnected = memo(() => {
  const dispatch = useAppDispatch();
  const { t } = useTranslation();
  const repositoryId = useAppSelector(lastLoadedRepositoryIdSelector);
  const repositoryPath = useAppSelector(
    lastLoadedRepositoryRepositoryPathSelector
  );
  const branchName = useAppSelector(lastLoadedRepositoryBranchNameSelector);
  const hasConflicts = useAppSelector(lastLoadedRepositoryHasConflictsSelector);
  // Aborting a merge mid-commit would pull state out from under the commit.
  const isCommitting = useAppSelector((state) => state.revisions.isCommitting);
  const store = useStore<RootState>();

  const handleCancel = useCallback(async () => {
    if (!repositoryId || !repositoryPath) return;
    if (store.getState().revisions.isCommitting) return;

    if (hasConflicts) {
      const dialogResult = await dispatch(
        confirmationDialog({
          title: t("conflicts.abort.dialog.title"),
          content: (
            <div>
              <Text variant="paragraphMD">
                {t("conflicts.abort.dialog.primaryText")}
              </Text>
              <Text variant="paragraphMD" css={criticalDialogTextStyle}>
                {t("conflicts.abort.dialog.criticalText")}
              </Text>
            </div>
          ),
          confirmButtonText: t("conflicts.abort.dialog.confirmButton"),
          confirmButtonVariant: "critical",
        })
      ).unwrap();

      if (
        dialogResult.response !== ConfirmationDialogResponse.CONFIRM ||
        store.getState().revisions.isCommitting
      ) {
        return;
      }

      try {
        await dispatch(
          loreBranchMergeAbort({
            repositoryPath,
            repositoryId,
            showProgress: true,
          })
        ).unwrap();
      } catch (error) {
        console.error((error as Error).message ?? String(error));
        return;
      }
    }

    // Don't clear staging / commit draft here for the non-conflict flow. The
    // navigation guard in SubmitChangesFormConnected clears it only after the
    // user confirms the "Cancel Commit" dialog; clearing eagerly would unstage
    // the sidebar selection before they confirm.
    if (branchName) {
      dispatch(
        push(buildFileBrowserUrl(repositoryId, branchName), "cancel-commit")
      );
    }
  }, [
    dispatch,
    repositoryId,
    repositoryPath,
    branchName,
    hasConflicts,
    store,
    t,
  ]);

  return (
    <Button
      fullWidth
      variant="solid"
      disabled={isCommitting}
      onClick={handleCancel}
    >
      {t("cancel")}
    </Button>
  );
});
