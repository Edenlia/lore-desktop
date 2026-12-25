// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { Checkbox, Link, Text, themeVars, Tooltip } from "@epicgames/eds-react";
import { filesTreeListStagedDirectories } from "@renderer/state/actions/filesTreeListStagedDirectories";
import { useAppDispatch, useAppSelector } from "@renderer/state/hooks";
import { fileTreeSelectedPathSelector } from "@renderer/state/selectors/fileTreeSelectedPathSelector";
import {
  lastLoadedRepositoryChangesFileTreeSelector,
  selectStatusTree,
} from "@renderer/state/selectors/lastLoadedRepositoryChangesFileTreeSelector";
import {
  lastLoadedRepositoryIdSelector,
  lastLoadedRepositoryRevisionLocalSelector,
  lastLoadedRepositoryRevisionSelector,
  lastLoadedRepositoryStatusFilesSelector,
} from "@renderer/state/selectors/lastLoadedRepositorySelector";
import { selectLastLoadedRepositoryStatusFileIndexes } from "@renderer/state/selectors/lastLoadedRepositoryStatusFileIndexesSelector";
import { selectMissingStagedDirectories } from "@renderer/state/selectors/missingStagedDirectoriesSelector";
import {
  addAlertBanner,
  removeAlertBanner,
} from "@renderer/state/slices/alertBannersSlice";
import {
  dropDirectoryListings,
  setDirectoryListings,
} from "@renderer/state/slices/filesTreeSlice";
import {
  setOptimisticStaging,
  setOptimisticStagingBulk,
} from "@renderer/state/slices/submitFlowSlice";
import { spacing } from "@renderer/theme/spacing";
import { checkBoxWithTextStyle } from "@renderer/theme/styles";
import i18nInstance from "@renderer/utils/i18n";
import { STABLE_EMPTY_OBJECT } from "@renderer/utils/stableReferences";
import { buildSubmitFlowUrl } from "@renderer/utils/urlHelpers";
import {
  createElement,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
} from "react";
import { useTranslation } from "react-i18next";
import { push } from "redux-first-history";

import { FilesTree } from "../../FilesTree";

import type { LinkProps } from "@epicgames/eds-react";
import type { AppDispatch } from "@renderer/state/store";
import type { CssProps } from "@renderer/theme/styles";
import type { FsNode } from "@shared/fs";
import type { MouseEvent, ReactElement } from "react";

const submitFlowFilesTreeWrapperStyle: CssProps = {
  display: "flex",
  alignItems: "center",
  marginLeft: spacing(),
  gap: spacing(),
  cursor: "pointer",
  width: "100%",
  borderRadius: themeVars.size.borderRadius[5],
  "&:hover": {
    background: themeVars.color.background.fill.subtle.hover,
  },
};

// Survives unmount: this component suspends by throwing, so the mount that
// starts the load is not the one that finishes it — clearing on unmount re-armed
// the guard and reloaded every directory again. Keyed so a real repository or
// revision change still reloads. Module scope assumes a single mounted submit
// tree; tests reset it via __resetSubmitFlowLoadGuardForTests.
let loadedKey: string | null = null;
// The missing-directory set the last load settled on. The key alone can't
// tell whether the tree is complete (new folders, a bucket refilled by the
// File Browser), and the set can't be required empty because unresolvable
// directories never leave it — so the guard re-arms when it changes.
let settledMissing: string | null = null;
let inFlightLoad: Promise<void> | null = null;

// A directory can vanish between the watcher event that named it and the read,
// which a second attempt usually resolves. Past this budget the failure is
// persistent, and since the guard re-arms on every render an unbounded retry
// would pin the renderer — so the result is accepted, reported, and left
// retryable by the user (see the banner's link below). Applies to partial and
// total failure alike.
const MAX_LOAD_ATTEMPTS = 2;
let attemptedKey: string | null = null;
let attempts = 0;
// The banner is keyed to the failed load, so a later successful load under a
// new key must clear it or it keeps describing a tree no longer shown.
let reportedAlertId: string | null = null;

export function __resetSubmitFlowLoadGuardForTests(): void {
  loadedKey = null;
  settledMissing = null;
  inFlightLoad = null;
  attemptedKey = null;
  attempts = 0;
  reportedAlertId = null;
}

function clearReportedFailure(dispatch: AppDispatch): void {
  if (reportedAlertId === null) return;
  dispatch(removeAlertBanner(reportedAlertId));
  reportedAlertId = null;
}

function settle(loadKey: string, missing: string): void {
  loadedKey = loadKey;
  settledMissing = missing;
}

function reportLoadFailure(
  dispatch: AppDispatch,
  loadKey: string,
  hashId: string,
  message: string
): void {
  const alertId = `staged-directories-incomplete:${loadKey}`;
  if (reportedAlertId !== alertId) clearReportedFailure(dispatch);
  reportedAlertId = alertId;
  dispatch(
    addAlertBanner({
      // Stable id keyed to the load so repeated failures don't stack.
      id: alertId,
      status: "warning",
      message,
      // The automatic budget is spent, so without this the tree stays
      // gapped until revisionLocal moves. Dropping the bucket forces a full
      // re-list and the store change re-renders the guard.
      link: createElement(
        Link,
        {
          onClick: (event: MouseEvent) => {
            event.preventDefault();
            clearReportedFailure(dispatch);
            attemptedKey = null;
            loadedKey = null;
            settledMissing = null;
            dispatch(dropDirectoryListings({ hashId }));
          },
        },
        i18nInstance.t("submit.filesTree.incomplete.retry")
      ) as ReactElement<LinkProps>,
    })
  );
}

function beginLoad(
  dispatch: AppDispatch,
  loadKey: string,
  hashId: string
): Promise<void> {
  if (attemptedKey !== loadKey) {
    attemptedKey = loadKey;
    attempts = 0;
  }
  attempts++;

  return dispatch(filesTreeListStagedDirectories())
    .unwrap()
    .then(
      ({ failedPaths, stillMissing }) => {
        inFlightLoad = null;

        // A partial load is not a loaded tree here: the user stages and commits
        // against what this renders, so a silently missing directory is a wrong
        // answer, not a degraded one. Unsetting the key re-arms the guard.
        if (failedPaths.length === 0) {
          attempts = 0;
          settle(loadKey, stillMissing.join("\n"));
          clearReportedFailure(dispatch);
          return;
        }
        if (attempts < MAX_LOAD_ATTEMPTS) {
          loadedKey = null;
          return;
        }

        settle(loadKey, stillMissing.join("\n"));
        reportLoadFailure(
          dispatch,
          loadKey,
          hashId,
          i18nInstance.t("submit.filesTree.incomplete", {
            count: failedPaths.length,
          })
        );
      },
      (error: unknown) => {
        // Clear so a retry is possible; leaving it set would suspend forever.
        inFlightLoad = null;
        if (attempts < MAX_LOAD_ATTEMPTS) throw error;

        console.error("[submitFlow] staged directories failed to load", error);
        // Seed the bucket so the retry link has one to drop to trigger a
        // re-render, then settle on what is missing after seeding.
        dispatch(setDirectoryListings({ hashId, listings: [] }));
        settle(
          loadKey,
          dispatch((_, getState) =>
            selectMissingStagedDirectories(getState()).join("\n")
          )
        );
        reportLoadFailure(
          dispatch,
          loadKey,
          hashId,
          i18nInstance.t("submit.filesTree.loadFailed")
        );
      }
    );
}

export interface ISubmitFlowFilesTreeConnectedProps {
  scrollElement?: HTMLElement | null;
}

export const SubmitFlowFilesTreeConnected = ({
  scrollElement,
}: ISubmitFlowFilesTreeConnectedProps) => {
  const dispatch = useAppDispatch();
  const { t } = useTranslation();

  const repositoryId = useAppSelector(lastLoadedRepositoryIdSelector);
  const statusFiles = useAppSelector(lastLoadedRepositoryStatusFilesSelector);
  const hashId = useAppSelector(lastLoadedRepositoryRevisionSelector);
  const revisionLocal = useAppSelector(
    lastLoadedRepositoryRevisionLocalSelector
  );
  const filesTree = useAppSelector(lastLoadedRepositoryChangesFileTreeSelector);
  const selectedFilePath = useAppSelector(fileTreeSelectedPathSelector);
  const optimisticStaging = useAppSelector(
    (state) =>
      state.submitFlow.optimisticStaging[repositoryId ?? ""] ??
      STABLE_EMPTY_OBJECT
  );
  const statusFileIndexes = useAppSelector(
    selectLastLoadedRepositoryStatusFileIndexes
  );
  // revisionCommit takes no paths and commits whatever the SDK has staged, and
  // the commit wipes optimisticStaging, so a toggle made mid-commit is lost.
  const isCommitting = useAppSelector((state) => state.revisions.isCommitting);

  // Observes the tree itself, not just the key: resetFilesTree() on a repo
  // round-trip, the File Browser refilling the bucket with only "/", and
  // folders created between visits all leave revisionLocal matched.
  const missing = useAppSelector((state) =>
    selectStatusTree(state)
      ? null
      : selectMissingStagedDirectories(state).join("\n")
  );

  // revisionLocal, not revision: listings are stored under
  // statusRevision.revisionLocal and the tree reads the same bucket. A local
  // commit or sync advances revisionLocal while revision can stay put, which
  // would leave this key matched and the tree pointed at an empty bucket.
  const loadKey = `${repositoryId ?? ""}:${revisionLocal ?? ""}`;
  if (
    missing !== null &&
    (loadedKey !== loadKey || settledMissing !== missing)
  ) {
    inFlightLoad ??= beginLoad(dispatch, loadKey, revisionLocal ?? "");
    throw inFlightLoad;
  }

  const onFileClick = useCallback(
    (node: FsNode) => {
      if (!repositoryId || !hashId) return;
      if (node.type !== "directory") {
        const url = buildSubmitFlowUrl(repositoryId, node.relativePath);

        dispatch(push(url));
      }
    },
    [dispatch, hashId, repositoryId]
  );

  const onDirectoryClick = useCallback(
    (node: FsNode, _willOpen: boolean) => {
      if (repositoryId) {
        const url = buildSubmitFlowUrl(repositoryId, `${node.relativePath}/`);

        dispatch(push(url));
      }
    },
    [repositoryId, dispatch]
  );

  // statusFiles is a fresh array each status read and optimisticStaging gets a
  // new identity on every staging toggle. Closing over either would churn the
  // row callbacks' identities, which FilesTreeNode's comparator now compares.
  // No dep array: mirror on every render, as in RevisionsHistoryConnected.
  const statusFilesRef = useRef(statusFiles);
  const optimisticStagingRef = useRef(optimisticStaging);
  const statusFileIndexesRef = useRef(statusFileIndexes);
  const isCommittingRef = useRef(isCommitting);
  useLayoutEffect(() => {
    statusFilesRef.current = statusFiles;
    optimisticStagingRef.current = optimisticStaging;
    statusFileIndexesRef.current = statusFileIndexes;
    isCommittingRef.current = isCommitting;
  });

  const updateStagingIfNeeded = useCallback(
    (filePath: string, selected: boolean, currentFlagStaged: boolean) => {
      if (!repositoryId) return;

      const optimisticValue = optimisticStagingRef.current[filePath];
      const currentlyStaged =
        optimisticValue !== undefined ? optimisticValue : currentFlagStaged;

      if (currentlyStaged !== selected) {
        dispatch(
          setOptimisticStaging({
            repositoryId,
            filePath,
            isStaged: selected,
          })
        );
      }
    },
    [dispatch, repositoryId]
  );

  const onSelectedAllClick = useCallback(
    (selected: boolean) => {
      const currentStatusFiles = statusFilesRef.current;
      if (!repositoryId || !currentStatusFiles || isCommittingRef.current) {
        return;
      }

      const resolvedConflicts =
        statusFileIndexesRef.current?.resolvedConflictPathsSet;
      const currentOptimistic = optimisticStagingRef.current;

      const entries: Record<string, boolean> = Object.create(null);
      for (const file of currentStatusFiles) {
        // Unchecking "stage all" must not unstage resolved conflicts — they
        // stay staged so the resolution isn't lost at commit time.
        if (!selected && resolvedConflicts?.has(file.path)) continue;
        const optimisticValue = currentOptimistic[file.path];
        const currentlyStaged =
          optimisticValue !== undefined ? optimisticValue : file.flagStaged;
        if (currentlyStaged !== selected) {
          entries[file.path] = selected;
        }
      }

      if (Object.keys(entries).length) {
        dispatch(setOptimisticStagingBulk({ repositoryId, entries }));
      }
    },
    [repositoryId, dispatch]
  );

  const onSelectedClick = useCallback(
    (node: FsNode, selected: boolean) => {
      const currentStatusFiles = statusFilesRef.current;
      if (!repositoryId || !currentStatusFiles || isCommittingRef.current) {
        return;
      }

      if (node.type === "directory") {
        const prefix = node.relativePath + "/";
        const currentOptimistic = optimisticStagingRef.current;
        const resolvedConflicts =
          statusFileIndexesRef.current?.resolvedConflictPathsSet;
        const entries: Record<string, boolean> = Object.create(null);

        for (const statusFile of currentStatusFiles) {
          // Same rule as deselect-all: unchecking a folder must not unstage
          // resolved conflicts beneath it — they stay staged so the
          // resolution isn't lost at commit time.
          if (!selected && resolvedConflicts?.has(statusFile.path)) continue;
          if (
            statusFile.path === node.relativePath ||
            statusFile.path.startsWith(prefix)
          ) {
            const optimisticValue = currentOptimistic[statusFile.path];
            const currentlyStaged =
              optimisticValue !== undefined
                ? optimisticValue
                : statusFile.flagStaged;
            if (currentlyStaged !== selected) {
              entries[statusFile.path] = selected;
            }
          }
        }

        if (Object.keys(entries).length) {
          dispatch(setOptimisticStagingBulk({ repositoryId, entries }));
        }
        return;
      }

      const statusFile = currentStatusFiles.find(
        (f) => f.path === node.relativePath
      );
      if (statusFile) {
        updateStagingIfNeeded(
          node.relativePath,
          selected,
          statusFile.flagStaged
        );
      }
    },
    [repositoryId, dispatch, updateStagingIfNeeded]
  );

  const allFilesStaged = useMemo(() => {
    if (!statusFiles) return false;

    return statusFiles.every((file) => {
      const optimisticValue = optimisticStaging[file.path];
      return optimisticValue !== undefined ? optimisticValue : file.flagStaged;
    });
  }, [statusFiles, optimisticStaging]);

  return (
    <>
      {/* On the wrapper, not the checkbox: a disabled checkbox blocks the
      tooltip's hover. Stage-all only — per-row tooltips cost too much to mount
      on large change lists. */}
      <Tooltip
        label={t("submit.stage.commitInProgress")}
        disabled={!isCommitting}
      >
        <div css={submitFlowFilesTreeWrapperStyle}>
          <Checkbox
            css={checkBoxWithTextStyle}
            label={<Text variant="paragraphMD">{t("submit.stage.all")}</Text>}
            checked={allFilesStaged}
            disabled={isCommitting}
            onChange={onSelectedAllClick}
          />
        </div>
      </Tooltip>
      <FilesTree
        tree={filesTree}
        selectedFilePath={selectedFilePath}
        scrollElement={scrollElement}
        onFileClick={onFileClick}
        onDirectoryClick={onDirectoryClick}
        onSelectedClick={onSelectedClick}
        selectable
        selectionDisabled={isCommitting}
        expandedByDefault
      />
    </>
  );
};
