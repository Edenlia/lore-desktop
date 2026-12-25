// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { Button, Text, TextField, themeVars } from "@epicgames/eds-react";
import { openOperation } from "@renderer/observability/operation";
import { toOperationRef } from "@renderer/observability/operationRefs";
import {
  confirmationDialog,
  ConfirmationDialogResponse,
} from "@renderer/state/actions/confirmationDialog";
import { loreRevisionCommit } from "@renderer/state/actions/loreRevisionCommit";
import {
  useAppDispatch,
  useAppSelector,
  useAppStore,
} from "@renderer/state/hooks";
import { lastLoadedRepositoryHasConflictsSelector } from "@renderer/state/selectors/lastLoadedRepositoryHasConflictsSelector";
import {
  currentRepositoryIsScannedSelector,
  lastLoadedRepositoryBranchNameSelector,
  lastLoadedRepositoryIdSelector,
  lastLoadedRepositoryRepositoryPathSelector,
  lastLoadedRepositoryStatusFilesSelector,
} from "@renderer/state/selectors/lastLoadedRepositorySelector";
import { lastLoadedRepositoryUnresolvedConflictFilesSelector } from "@renderer/state/selectors/lastLoadedRepositoryUnresolvedConflictFilesSelector";
import {
  clearCommitDraft,
  clearOptimisticStaging,
  setCommitDraft,
} from "@renderer/state/slices/submitFlowSlice";
import { history } from "@renderer/state/store";
import { spacing } from "@renderer/theme/spacing";
import { criticalDialogTextStyle } from "@renderer/theme/styles";
import { isCancellation } from "@renderer/utils/awaitLoreInvoke";
import { FIELD_LIMITS } from "@renderer/utils/fieldLimits";
import {
  submitChangesResolver,
  type SubmitChangesFormSchema,
} from "@renderer/utils/formResolvers";
import { STABLE_EMPTY_OBJECT } from "@renderer/utils/stableReferences";
import {
  buildRevisionsUrl,
  matchSubmitFlowPath,
  matchFileBrowserPath,
  matchRevisionsPath,
  safeDecode,
} from "@renderer/utils/urlHelpers";
import { findStagedTopLevelDeletedFolders } from "@renderer/utils/viewEmptiedDirectories";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Controller, useForm } from "react-hook-form";
import { useTranslation } from "react-i18next";
import { push } from "redux-first-history";

import { CancelFlowButtonConnected } from "../CancelFlowButtonConnected";
import { SubmitFlowStatusConnected } from "../SubmitFlowStatusConnected";

import type { CssProps } from "@renderer/theme/styles";
import type { FieldValues } from "react-hook-form";

const submitChangesFormStyle: CssProps = {
  display: "flex",
  flexDirection: "column",
  height: "100%",
};

const submitChangesTextareaStyle: CssProps = {
  height: "100%",
  marginTop: spacing(2),
  "div:nth-of-type(2)": {
    height: "100%",
    padding: spacing(2, 0),
    div: {
      height: "100%",
      textarea: { resize: "none", height: "100%" },
    },
  },
};

const buttonsColumnStyle: CssProps = {
  display: "flex",
  flexDirection: "column",
  gap: spacing(),
  marginTop: spacing(2),
  flexShrink: 0,
};

const scanHintStyle: CssProps = {
  color: themeVars.color.foreground.secondary,
};

const isDraftBlank = (summary?: string, description?: string) =>
  !summary?.trim() && !description?.trim();

export const SubmitChangesFormConnected = () => {
  const dispatch = useAppDispatch();
  const { t } = useTranslation();

  const repositoryId = useAppSelector(lastLoadedRepositoryIdSelector);
  const repositoryPath = useAppSelector(
    lastLoadedRepositoryRepositoryPathSelector
  );
  const statusFiles = useAppSelector(lastLoadedRepositoryStatusFilesSelector);
  const branchName = useAppSelector(lastLoadedRepositoryBranchNameSelector);
  const isCommitting = useAppSelector((state) => state.revisions.isCommitting);
  const location = useAppSelector((state) => state.router.location);
  const hasUnresolvedConflicts = useAppSelector(
    lastLoadedRepositoryUnresolvedConflictFilesSelector
  );
  const hasConflicts = useAppSelector(lastLoadedRepositoryHasConflictsSelector);
  // Load skips the FS scan; statusFiles is incomplete until a scan runs, so
  // block commits until then.
  const isScanned = useAppSelector(currentRepositoryIsScannedSelector);
  const optimisticStaging = useAppSelector(
    (state) =>
      state.submitFlow.optimisticStaging[repositoryId ?? ""] ??
      STABLE_EMPTY_OBJECT
  );
  const store = useAppStore();
  // Bumped by every external draft clear (commit, branch switch, merge,
  // merge abort, cancel elsewhere). Subscribing to the epoch rather than the
  // draft itself keeps re-renders to actual clears — the draft value is only
  // needed once, to seed defaultValues below.
  const draftClearedEpoch = useAppSelector(
    (state) => state.submitFlow.commitDraftClearedEpoch[repositoryId ?? ""] ?? 0
  );

  // One-shot store read: useForm only consumes defaultValues on first render,
  // and a live commitDraft subscription would re-render the form on every
  // debounced draft write for no observable effect.
  const [initialDraft] = useState(() =>
    repositoryId
      ? store.getState().submitFlow.commitDraft[repositoryId]
      : undefined
  );

  // Set to true before programmatic post-commit navigation to bypass the guard.
  const allowNextNavigationRef = useRef(false);

  const draftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Marks that the form has unsaved changes; the dispatched values always come
  // from getValues() at fire time so an external reset can't be overwritten.
  const pendingDraftRef = useRef<{
    summary: string;
    description: string;
  } | null>(null);

  const {
    control,
    handleSubmit,
    formState: { errors },
    reset,
    watch,
    getValues,
  } = useForm<SubmitChangesFormSchema>({
    defaultValues: {
      summary: initialDraft?.summary ?? "",
      description: initialDraft?.description ?? "",
    },
    resolver: submitChangesResolver,
  });

  // Clears the debounce timer and pending ref without dispatching, so the
  // unmount flush has nothing to resurrect after a cancel/clear.
  const discardPendingDraft = useCallback(() => {
    if (draftTimerRef.current !== null) {
      clearTimeout(draftTimerRef.current);
      draftTimerRef.current = null;
    }
    pendingDraftRef.current = null;
  }, []);

  // An external clear (commit, branch switch, merge/abort, cancel) deletes
  // the Redux draft but leaves this form populated — the debounce timer or
  // unmount flush would then read the still-populated fields and resurrect
  // the just-cleared draft. The ref makes mount a no-op: only epoch *changes*
  // observed while mounted are clears.
  const clearedEpochRef = useRef(draftClearedEpoch);
  useEffect(() => {
    if (clearedEpochRef.current === draftClearedEpoch) return;
    clearedEpochRef.current = draftClearedEpoch;
    discardPendingDraft();
    reset({ summary: "", description: "" });
  }, [draftClearedEpoch, discardPendingDraft, reset]);

  const flushDraft = useCallback(() => {
    if (draftTimerRef.current !== null) {
      clearTimeout(draftTimerRef.current);
      draftTimerRef.current = null;
    }
    if (!pendingDraftRef.current || !repositoryId) return;
    pendingDraftRef.current = null;
    const { summary, description } = getValues();
    if (!isDraftBlank(summary, description)) {
      dispatch(setCommitDraft({ repositoryId, summary, description }));
    }
  }, [dispatch, getValues, repositoryId]);

  const hasStagedFiles = useMemo(() => {
    if (!statusFiles) return false;

    return statusFiles.some((status) => {
      const optimisticValue = optimisticStaging[status.path];
      return optimisticValue !== undefined
        ? optimisticValue
        : status.flagStaged;
    });
  }, [statusFiles, optimisticStaging]);

  // Block navigation away when there are staged files, prompting the user to confirm.
  // Skip during conflict resolution: the cancel/abort flow has its own "Abort
  // Merge" dialog and navigates away itself. statusFiles still reports flagStaged
  // until the async status refresh completes, so this guard would otherwise fire
  // as a redundant second dialog.
  useEffect(() => {
    if (!hasStagedFiles || !repositoryId || hasConflicts) return;
    const unblock = history.block((tx) => {
      // Skip the prompt for post-commit nav, in-flow nav, and nav while this
      // repo commits; a commit always completes, and the draft is kept for a
      // failed retry.
      if (
        allowNextNavigationRef.current ||
        matchSubmitFlowPath(tx.location.pathname) ||
        (tx.location.state !== "cancel-commit" &&
          safeDecode(
            (
              matchFileBrowserPath(tx.location.pathname) ??
              matchRevisionsPath(tx.location.pathname)
            )?.params.repositoryId
          ) === repositoryId) ||
        store.getState().revisions.committingRepositoryId === repositoryId
      ) {
        unblock();
        tx.retry();
        return;
      }

      void (async () => {
        const result = await dispatch(
          confirmationDialog({
            title: t("submit.navigate.away.dialog.title"),
            content: t("submit.navigate.away.dialog.text"),
          })
        ).unwrap();

        if (result.response === ConfirmationDialogResponse.CONFIRM) {
          discardPendingDraft();
          dispatch(clearOptimisticStaging({ repositoryId }));
          dispatch(clearCommitDraft({ repositoryId }));
          unblock();
          tx.retry();
        }
      })();
    });

    return unblock;
  }, [
    hasStagedFiles,
    repositoryId,
    hasConflicts,
    discardPendingDraft,
    dispatch,
    store,
    t,
    location?.pathname,
  ]);

  // Debounce draft persistence to Redux (~500ms). External clears (commit,
  // branch switch, merge/abort, cancel) delete the Redux draft; the
  // commitDraftClearedEpoch effect above then discards pending typing and
  // resets the fields so neither the timer nor the unmount flush can
  // resurrect the cleared draft.
  useEffect(() => {
    const subscription = watch(({ summary, description }) => {
      if (!repositoryId) return;

      // Both fields cleared — cancel any pending timer and wipe the Redux
      // draft unconditionally. Gating this on a pending timer would miss a
      // draft restored from Redux and then deleted without typing first: the
      // stale copy would survive and reappear on the next visit.
      if (isDraftBlank(summary, description)) {
        if (draftTimerRef.current !== null) {
          clearTimeout(draftTimerRef.current);
          draftTimerRef.current = null;
        }
        pendingDraftRef.current = null;
        dispatch(clearCommitDraft({ repositoryId }));
        // This clear is our own, not external: skip the epoch reset so
        // whitespace the user just typed is not wiped from the fields.
        clearedEpochRef.current =
          store.getState().submitFlow.commitDraftClearedEpoch[repositoryId] ??
          0;
        return;
      }

      pendingDraftRef.current = {
        summary: summary ?? "",
        description: description ?? "",
      };
      if (draftTimerRef.current !== null) {
        clearTimeout(draftTimerRef.current);
      }
      // Read live form values at fire time: the epoch effect resets the
      // fields on an external clear, so a timer that outlives the clear
      // saves the (now empty) live values, not stale keystroke captures.
      draftTimerRef.current = setTimeout(() => {
        draftTimerRef.current = null;
        if (!pendingDraftRef.current) return;
        pendingDraftRef.current = null;
        const live = getValues();
        if (!isDraftBlank(live.summary, live.description)) {
          dispatch(
            setCommitDraft({
              repositoryId,
              summary: live.summary,
              description: live.description,
            })
          );
        }
      }, 500);
    });
    return () => {
      subscription.unsubscribe();
      // Flush on unmount so the draft survives navigation
      if (draftTimerRef.current !== null) {
        clearTimeout(draftTimerRef.current);
        draftTimerRef.current = null;
      }
      if (!pendingDraftRef.current || !repositoryId) return;
      pendingDraftRef.current = null;
      const live = getValues();
      if (!isDraftBlank(live.summary, live.description)) {
        dispatch(
          setCommitDraft({
            repositoryId,
            summary: live.summary,
            description: live.description,
          })
        );
      }
    };
  }, [dispatch, getValues, repositoryId, store, watch]);

  const onSubmit = useCallback(
    async ({ summary, description }: FieldValues) => {
      if (repositoryId) {
        const deletedTopLevelFolders = findStagedTopLevelDeletedFolders(
          statusFiles ?? [],
          optimisticStaging
        );
        if (deletedTopLevelFolders.length > 0) {
          const dialogResult = await dispatch(
            confirmationDialog({
              title: t("submit.deleteTopLevelFolder.dialog.title"),
              content: (
                <div>
                  <Text variant="paragraphMD">
                    {t("submit.deleteTopLevelFolder.dialog.text", {
                      count: deletedTopLevelFolders.length,
                      folders: deletedTopLevelFolders.join(", "),
                    })}
                  </Text>
                  <Text variant="paragraphMD" css={criticalDialogTextStyle}>
                    {t("submit.deleteTopLevelFolder.dialog.warning")}
                  </Text>
                </div>
              ),
              confirmButtonText: t(
                "submit.deleteTopLevelFolder.dialog.confirm"
              ),
              confirmButtonVariant: "critical",
            })
          ).unwrap();
          if (dialogResult.response !== ConfirmationDialogResponse.CONFIRM) {
            return;
          }
        }

        // Flush any pending debounced draft so Redux state is consistent
        flushDraft();
        const operation = openOperation("commit", "user");
        try {
          await dispatch(
            loreRevisionCommit({
              repositoryPath: repositoryPath ?? "",
              repositoryId,
              message: `${summary}\n${description}`,
              showProgress: true,
              operation: toOperationRef(operation),
            })
          ).unwrap();
          operation.settle("ok");
          reset();

          // Live location, scoped to this repository: the user may have left
          // mid-commit, possibly for another repository's submit flow.
          const submitFlowMatch = matchSubmitFlowPath(
            store.getState().router.location?.pathname ?? ""
          );
          if (submitFlowMatch?.params.repositoryId === repositoryId) {
            allowNextNavigationRef.current = true;
            dispatch(push(buildRevisionsUrl(repositoryId)));
          }
        } catch (error) {
          operation.settle(isCancellation(error) ? "cancelled" : "error");
          // don't clear form if the commit fails
          console.error((error as Error).message ?? String(error));
        }
      }
    },
    [
      dispatch,
      flushDraft,
      optimisticStaging,
      repositoryId,
      repositoryPath,
      reset,
      statusFiles,
      store,
      t,
    ]
  );

  return (
    <form css={submitChangesFormStyle} onSubmit={handleSubmit(onSubmit)}>
      <Controller
        defaultValue=""
        name="summary"
        control={control}
        render={({ field: { onChange, onBlur, value } }) => (
          <TextField
            label={t("summary")}
            placeholder={t("summary.placeholder")}
            required
            characterLimit={FIELD_LIMITS.COMMIT_SUMMARY}
            charactersLeftLabel={t("textField.charactersLeft")}
            charactersExceededLabel={t("textField.charactersExceeded")}
            inputProps={{ maxLength: FIELD_LIMITS.COMMIT_SUMMARY }}
            onChange={onChange}
            onBlur={() => {
              onBlur();
              flushDraft();
            }}
            value={value}
            error={
              errors.summary
                ? t(errors.summary.message?.toString() ?? "")
                : undefined
            }
          />
        )}
      />
      <Controller
        defaultValue=""
        name="description"
        control={control}
        render={({ field: { onChange, onBlur, value } }) => (
          <TextField
            multiline
            css={submitChangesTextareaStyle}
            label={t("description")}
            placeholder={t("description.placeholder")}
            characterLimit={FIELD_LIMITS.COMMIT_DESCRIPTION}
            charactersLeftLabel={t("textField.charactersLeft")}
            charactersExceededLabel={t("textField.charactersExceeded")}
            inputProps={{ maxLength: FIELD_LIMITS.COMMIT_DESCRIPTION }}
            onChange={onChange}
            onBlur={() => {
              onBlur();
              flushDraft();
            }}
            value={value}
          />
        )}
      />
      <div css={buttonsColumnStyle}>
        <Button
          fullWidth
          type="submit"
          disabled={
            !hasStagedFiles ||
            isCommitting ||
            hasUnresolvedConflicts ||
            !isScanned
          }
          loadingLabel={t("submit.revision.creating")}
          loading={isCommitting}
        >
          {t("submit.to", {
            branchName: branchName?.toUpperCase() ?? "",
          })}
        </Button>
        {!isScanned && !isCommitting && (
          <Text variant="paragraphXS" css={scanHintStyle}>
            {t("submit.scanRequired")}
          </Text>
        )}
        <CancelFlowButtonConnected />
      </div>
      <SubmitFlowStatusConnected />
    </form>
  );
};
