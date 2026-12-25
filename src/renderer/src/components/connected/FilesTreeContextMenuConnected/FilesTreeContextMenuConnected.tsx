// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import {
  ArrowDownToBracketIcon,
  ArrowTurnUpLeftIcon,
  ArrowUpRightFromSquareIcon,
  Button,
  ClockIcon,
  EyeSlashIcon,
  FileMinusIcon,
  FilePlusIcon,
  FolderMagnifierIcon,
  ScanIcon,
  Text,
  themeVars,
} from "@epicgames/eds-react";
import { AttributeContextMenu } from "@renderer/components/AttributeContextMenu";
import {
  confirmationDialog,
  ConfirmationDialogResponse,
} from "@renderer/state/actions/confirmationDialog";
import { filesTreeAddToIgnore } from "@renderer/state/actions/filesTreeAddToIgnore";
import { filesTreeDownloadAsset } from "@renderer/state/actions/filesTreeDownloadAsset";
import { filesTreeOpenItem } from "@renderer/state/actions/filesTreeOpenItem";
import { filesTreeOpenItemWith } from "@renderer/state/actions/filesTreeOpenItemWith";
import { loreFileReset } from "@renderer/state/actions/loreFileReset";
import { loreFileStage } from "@renderer/state/actions/loreFileStage";
import { loreFileUnstage } from "@renderer/state/actions/loreFileUnstage";
import {
  loreLoadRepository,
  openRepositoryOperation,
} from "@renderer/state/actions/loreLoadRepository";
import { loreRepositoryScan } from "@renderer/state/actions/loreRepositoryScan";
import { useAppDispatch, useAppSelector } from "@renderer/state/hooks";
import {
  currentRepositoryIsScanInProgressSelector,
  lastLoadedRepositoryIdSelector,
  lastLoadedRepositoryIgnoredPathsSelector,
  lastLoadedRepositoryOutOfViewPathsSelector,
  lastLoadedRepositoryRepositoryPathSelector,
  lastLoadedRepositoryStatusFilesSelector,
} from "@renderer/state/selectors/lastLoadedRepositorySelector";
import { selectLastLoadedRepositoryStatusFileIndexes } from "@renderer/state/selectors/lastLoadedRepositoryStatusFileIndexesSelector";
import { addAlertBanner } from "@renderer/state/slices/alertBannersSlice";
import { spacing } from "@renderer/theme/spacing";
import {
  criticalDialogTextStyle,
  zIndex,
  type CssProps,
} from "@renderer/theme/styles";
import { createIsPathExcluded } from "@renderer/utils/createIsPathExcluded";
import { isIgnoreRuleFile } from "@renderer/utils/isIgnoreRuleFile";
import { readStagingLocks } from "@renderer/utils/stagingLocks";
import { getChangedPathSets } from "@renderer/utils/statusFilesSummary";
import {
  toRepositoryFullPath,
  toRepositoryRelativePathOrNull,
} from "@renderer/utils/toRepositoryRelativePaths";
import {
  buildRevisionsUrl,
  matchFileBrowserPath,
  matchRevisionsPath,
  buildSubmitFlowUrl,
  matchSubmitFlowPath,
} from "@renderer/utils/urlHelpers";
import { isRepositoryMetadataPath } from "@shared/fs";
import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "react-redux";
import { push } from "redux-first-history";

import type { LoreRepositoryStatusFileEventData } from "@lore-vcs/sdk/types/events";
import type { RootState } from "@renderer/state/store";

const contextMenuWrapperStyle: CssProps = {
  position: "fixed",
  display: "flex",
  flexDirection: "column",
  alignItems: "flex-start",
  gap: spacing(1),
  zIndex: zIndex.menuLevel,
  background: themeVars.color.neutral[200],
  borderRadius: themeVars.size.borderRadius[4],
  border: `1px solid ${themeVars.color.border.subdued}`,
  padding: spacing(),
  minWidth: "200px",
};

const contextMenuItemStyle: CssProps = {
  width: "100%",
  justifyContent: "flex-start",
};

const contextMenuIconStyle: CssProps = {
  width: "12px !important",
  height: "12px !important",
  marginRight: spacing(1.5),
};
// Linux has no standard app picker, so Open with is not offered there.
const canOpenWith = (platform: string) =>
  platform === "win32" || platform === "darwin";

const showInFolderLabelKey = (platform: string) =>
  platform === "win32" || platform === "darwin"
    ? `filesTree.contextMenu.showInFolder.${platform}`
    : "filesTree.contextMenu.showInFolder.other";

const STABLE_EMPTY_STATUS_FILES: LoreRepositoryStatusFileEventData[] = [];

export const contextMenuAttributeName = "data-context-menu-target";
// FsNodeType of the right-clicked entry, read off `target` to gate
// folder-only items ("Scan folder").
export const contextMenuNodeTypeAttributeName = "data-context-menu-target-type";
// True when the entry is its own separate Lore repository
// (FsNode.isNestedRepository); gates stage/scan/revert off for it.
export const contextMenuIsNestedRepositoryAttributeName =
  "data-context-menu-target-is-nested-repository";

export const FilesTreeContextMenuConnected = () => {
  const { t } = useTranslation();
  const dispatch = useAppDispatch();
  // The preload always sets window.electron, but tests that render this menu
  // inside other trees don't; fall back to the generic labels there.
  const platform = window.electron?.process.platform ?? "";
  const repositoryId = useAppSelector(lastLoadedRepositoryIdSelector);
  const repositoryPath = useAppSelector(
    lastLoadedRepositoryRepositoryPathSelector
  );
  const statusFiles = useAppSelector(lastLoadedRepositoryStatusFilesSelector);
  const ignoredPaths = useAppSelector(lastLoadedRepositoryIgnoredPathsSelector);
  const outOfViewPaths = useAppSelector(
    lastLoadedRepositoryOutOfViewPathsSelector
  );
  const isScanInProgress = useAppSelector(
    currentRepositoryIsScanInProgressSelector
  );
  const location = useAppSelector((state) => state.router.location);
  // A staging change made mid-commit never reaches the commit and is then
  // discarded with optimisticStaging, so staging is locked until it settles.
  const isCommitting = useAppSelector((state) => state.revisions.isCommitting);
  // Revert unstages before it resets, so it is locked too; the store is read on
  // click and after the dialog because a dialog can outlive the commit start.
  const store = useStore<RootState>();
  // Same lookup the tree draws its staged markers from, so the menu cannot
  // contradict them; a local pass over statusFiles would miss optimisticStaging.
  const statusFileIndexes = useAppSelector(
    selectLastLoadedRepositoryStatusFileIndexes
  );

  // fileStage/fileUnstage on a directory only act on descendants already flagged
  // dirty; an explicit file path is always diffed against the filesystem.
  const expandToFilePaths = useCallback(
    (
      relativePath: string,
      isDirectory: boolean,
      stagedOnly: boolean
    ): string[] => {
      if (!repositoryPath || !relativePath) return [];
      const locked = readStagingLocks(repositoryPath);
      if (!isDirectory) {
        return locked.has(relativePath)
          ? []
          : [toRepositoryFullPath(repositoryPath, relativePath)];
      }

      const prefix = `${relativePath}/`;
      const paths: string[] = [];
      const include = (path: string): boolean =>
        !locked.has(path) &&
        (!stagedOnly || (statusFileIndexes?.stagedPathsSet.has(path) ?? false));

      // A deleted directory carries a status entry of its own, with or without
      // listed descendants, and it stages and unstages separately from them.
      if (
        statusFileIndexes?.statusByPath[relativePath] &&
        include(relativePath)
      ) {
        paths.push(toRepositoryFullPath(repositoryPath, relativePath));
      }
      for (const file of statusFiles ?? []) {
        if (!file.path.startsWith(prefix) || !include(file.path)) continue;
        paths.push(toRepositoryFullPath(repositoryPath, file.path));
      }

      return paths;
    },
    [repositoryPath, statusFiles, statusFileIndexes]
  );

  const isPathIgnored = useMemo(
    () => createIsPathExcluded(ignoredPaths),
    [ignoredPaths]
  );
  // addIgnoredPaths has no out-of-view counterpart, so gate the same way or
  // an already-out-of-view path ends up in both sets.
  const isPathOutOfView = useMemo(
    () => createIsPathExcluded(outOfViewPaths),
    [outOfViewPaths]
  );

  const onAddToIgnoreClick = useCallback(
    (relativePath: string, isDirectory: boolean, cb: () => void) => {
      if (!repositoryPath || !relativePath) return;
      dispatch(
        filesTreeAddToIgnore({
          repositoryPath,
          relativePath,
          isDirectory,
        })
      )
        .unwrap()
        .catch(() => {
          dispatch(
            addAlertBanner({
              // Stable id keyed to the repo so repeated failures don't stack.
              id: `add-to-ignore-error:${repositoryPath}`,
              status: "warning",
              message: t("filesTree.contextMenu.addToIgnore.error"),
            })
          );
        });
      cb();
    },
    [dispatch, repositoryPath, t]
  );

  const onDownloadClick = useCallback(
    async (fullPath: string, cb: () => void) => {
      const path = fullPath.substring(repositoryPath?.length ?? 0);
      await dispatch(filesTreeDownloadAsset({ path }));

      cb();
    },
    [dispatch, repositoryPath]
  );

  const onOpenClick = useCallback(
    (relativePath: string, cb: () => void) => {
      cb();
      dispatch(filesTreeOpenItem({ relativePath }));
    },
    [dispatch]
  );

  const onOpenWithClick = useCallback(
    (relativePath: string, cb: () => void) => {
      cb();
      dispatch(filesTreeOpenItemWith({ relativePath }));
    },
    [dispatch]
  );

  const onShowInFolderClick = useCallback(
    (relativePath: string, cb: () => void) => {
      cb();
      window.api.showRepositoryItemInFolder(relativePath).catch(() => {
        dispatch(
          addAlertBanner({
            id: `show-in-folder-error:${repositoryPath}`,
            status: "warning",
            message: t("filesTree.contextMenu.showInFolder.error"),
          })
        );
      });
    },
    [dispatch, repositoryPath, t]
  );

  const onRevertClick = useCallback(
    async (path: string, cb: () => void) => {
      if (store.getState().revisions.isCommitting) return;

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
        })
      ).unwrap();

      if (
        dialogResult.response === ConfirmationDialogResponse.CONFIRM &&
        !store.getState().revisions.isCommitting
      ) {
        await dispatch(
          loreFileReset({
            paths: [path],
            repositoryPath: repositoryPath ?? "",
            repositoryId: repositoryId ?? "",
            showProgress: true,
          })
        ).unwrap();

        cb();
      }
    },
    [dispatch, repositoryId, repositoryPath, store, t]
  );

  const onUnstageClick = useCallback(
    async (relativePath: string, isDirectory: boolean, cb: () => void) => {
      // Staged descendants only, so the batched optimistic update and the
      // scoped status refresh that follows cover exactly what changed.
      const paths = expandToFilePaths(relativePath, isDirectory, true);
      if (!paths.length) {
        cb();
        return;
      }

      const matchSubmitFlow = matchSubmitFlowPath(location?.pathname ?? "");

      await dispatch(
        loreFileUnstage({
          paths,
          repositoryPath: repositoryPath ?? "",
          repositoryId: repositoryId ?? "",
          showProgress: true,
        })
      ).unwrap();

      if (!matchSubmitFlow && repositoryId) {
        dispatch(push(buildSubmitFlowUrl(repositoryId, "")));
      }

      cb();
    },
    [
      dispatch,
      expandToFilePaths,
      location?.pathname,
      repositoryId,
      repositoryPath,
    ]
  );

  const onStageClick = useCallback(
    async (relativePath: string, isDirectory: boolean, cb: () => void) => {
      const paths = expandToFilePaths(relativePath, isDirectory, false);
      if (!paths.length) {
        cb();
        return;
      }

      const matchSubmitFlow = matchSubmitFlowPath(location?.pathname ?? "");

      await dispatch(
        loreFileStage({
          paths,
          repositoryPath: repositoryPath ?? "",
          repositoryId: repositoryId ?? "",
          showProgress: true,
        })
      ).unwrap();

      if (!matchSubmitFlow && repositoryId) {
        dispatch(push(buildSubmitFlowUrl(repositoryId, "")));
      }

      cb();
    },
    [
      dispatch,
      expandToFilePaths,
      location?.pathname,
      repositoryId,
      repositoryPath,
    ]
  );

  const onScanFolderClick = useCallback(
    (folderFullPath: string, folderRelativePath: string, cb: () => void) => {
      if (!repositoryPath || !repositoryId) return;
      // Close the menu first; defer the dispatch so the close paints before
      // the slice transition + IPC roundtrip.
      cb();
      setTimeout(() => {
        dispatch(
          loreRepositoryScan({
            reason: "user-folder",
            repositoryPath,
            repositoryId,
            // SDK expects absolute paths (matches stage/reset).
            folderPath: folderFullPath,
            folderRelativePath,
            showProgress: true,
          })
        );
      }, 0);
    },
    [dispatch, repositoryId, repositoryPath]
  );

  const onOpenAsRepositoryClick = useCallback(
    (nestedRepositoryPath: string, cb: () => void) => {
      // Close the menu first, same as Scan folder: the slice transition and
      // IPC round trip shouldn't hold the menu open.
      cb();
      setTimeout(() => {
        void (async () => {
          try {
            // repoSwitchMiddleware owns the redirect to the new root.
            await dispatch(
              loreLoadRepository({
                path: nestedRepositoryPath,
                operation: openRepositoryOperation("user"),
              })
            ).unwrap();
          } catch {
            // loreLoadRepository surfaces its own failure state; nothing
            // further to do here.
          }
        })();
      }, 0);
    },
    [dispatch]
  );

  return (
    <AttributeContextMenu attributeName={contextMenuAttributeName}>
      {({ x, y, attributeValue: fullPath, target, hide }) => {
        // Empty when the path is outside the repository, which leaves the status
        // lookups false and disables every item that would forward it to the SDK.
        const relativePath = repositoryPath
          ? (toRepositoryRelativePathOrNull(repositoryPath, fullPath) ?? "")
          : "";
        // Built here, not at render: the render prop only runs while the menu
        // is open, and the sets are cached per statusFiles array.
        const { conflict: conflictPaths, changed: changedPaths } =
          getChangedPathSets(statusFiles ?? STABLE_EMPTY_STATUS_FILES);
        const isConflict = Boolean(conflictPaths[relativePath]);
        const hasChanges = Boolean(changedPaths[relativePath]);
        // Folder-only gate (file/symlink/missing fall through to false).
        const nodeType = target.getAttribute(contextMenuNodeTypeAttributeName);
        const isDirectory = nodeType === "directory";
        const isNestedRepository =
          target.getAttribute(contextMenuIsNestedRepositoryAttributeName) ===
          "true";
        // Mirrors the tree's marker: every changed descendant staged, or — for a
        // directory with no changed descendants — its own status entry.
        const isStaged = isDirectory
          ? (statusFileIndexes?.directoryStagingMap[relativePath] ??
            statusFileIndexes?.stagedPathsSet.has(relativePath) ??
            false)
          : (statusFileIndexes?.stagedPathsSet.has(relativePath) ?? false);
        // Ignoring the ignore-rule file itself creates a confusing state, and
        // ignoring the metadata folder writes an inert rule, so both get the
        // same treatment as an already-ignored path.
        const isIgnored = relativePath
          ? isPathIgnored(relativePath) ||
            isPathOutOfView(relativePath) ||
            isIgnoreRuleFile(relativePath) ||
            isRepositoryMetadataPath(relativePath)
          : false;

        return (
          <div
            css={contextMenuWrapperStyle}
            style={{
              top: y,
              left: x,
            }}
          >
            <Button
              css={contextMenuItemStyle}
              icon={<FolderMagnifierIcon css={contextMenuIconStyle} />}
              variant="ghost"
              disabled={!relativePath}
              onClick={() => onShowInFolderClick(relativePath, hide)}
            >
              {t(showInFolderLabelKey(platform))}
            </Button>
            {isNestedRepository ? (
              <Button
                css={contextMenuItemStyle}
                icon={<ArrowUpRightFromSquareIcon css={contextMenuIconStyle} />}
                variant="ghost"
                onClick={() => onOpenAsRepositoryClick(fullPath, hide)}
              >
                {t("filesTree.contextMenu.openAsRepository")}
              </Button>
            ) : (
              <>
                <Button
                  css={contextMenuItemStyle}
                  icon={
                    <ArrowUpRightFromSquareIcon css={contextMenuIconStyle} />
                  }
                  variant="ghost"
                  disabled={!relativePath}
                  onClick={() => onOpenClick(relativePath, hide)}
                >
                  {t("filesTree.contextMenu.open")}
                </Button>
                {nodeType === "file" &&
                  relativePath &&
                  repositoryId &&
                  (matchFileBrowserPath(location?.pathname ?? "") ||
                    matchSubmitFlowPath(location?.pathname ?? "") ||
                    matchRevisionsPath(location?.pathname ?? "")) &&
                  !isRepositoryMetadataPath(relativePath) && (
                    <Button
                      css={contextMenuItemStyle}
                      icon={<ClockIcon css={contextMenuIconStyle} />}
                      variant="ghost"
                      onClick={() => {
                        hide();
                        dispatch(
                          push(
                            buildRevisionsUrl(repositoryId) +
                              "?" +
                              new URLSearchParams({ file: relativePath })
                          )
                        );
                      }}
                    >
                      {t("filesTree.contextMenu.history")}
                    </Button>
                  )}
                {nodeType === "file" && canOpenWith(platform) ? (
                  <Button
                    css={contextMenuItemStyle}
                    icon={
                      <ArrowUpRightFromSquareIcon css={contextMenuIconStyle} />
                    }
                    variant="ghost"
                    disabled={!relativePath}
                    onClick={() => onOpenWithClick(relativePath, hide)}
                  >
                    {t("filesTree.contextMenu.openWith")}
                  </Button>
                ) : null}
                {isDirectory ? (
                  <Button
                    css={contextMenuItemStyle}
                    icon={<ScanIcon css={contextMenuIconStyle} />}
                    variant="ghost"
                    disabled={isScanInProgress || !relativePath}
                    onClick={() =>
                      onScanFolderClick(fullPath, relativePath, hide)
                    }
                  >
                    {t("filesTree.contextMenu.scanFolder")}
                  </Button>
                ) : null}
                <Button
                  css={contextMenuItemStyle}
                  icon={<ArrowDownToBracketIcon css={contextMenuIconStyle} />}
                  variant="ghost"
                  onClick={() => onDownloadClick(fullPath, hide)}
                >
                  {t("download")}
                </Button>
                {!isIgnored ? (
                  <Button
                    css={contextMenuItemStyle}
                    icon={<EyeSlashIcon css={contextMenuIconStyle} />}
                    variant="ghost"
                    disabled={!relativePath}
                    onClick={() =>
                      onAddToIgnoreClick(relativePath, isDirectory, hide)
                    }
                  >
                    {t("filesTree.contextMenu.addToIgnore")}
                  </Button>
                ) : null}
                <Button
                  css={contextMenuItemStyle}
                  icon={<ArrowTurnUpLeftIcon css={contextMenuIconStyle} />}
                  variant="ghost"
                  disabled={!hasChanges || isConflict || isCommitting}
                  onClick={() => onRevertClick(fullPath, hide)}
                >
                  {t("revert.changes")}
                </Button>

                {isStaged ? (
                  <Button
                    css={contextMenuItemStyle}
                    icon={<FileMinusIcon css={contextMenuIconStyle} />}
                    variant="ghost"
                    disabled={isConflict || isCommitting}
                    onClick={() =>
                      onUnstageClick(relativePath, isDirectory, hide)
                    }
                  >
                    {t("unstage.changes")}
                  </Button>
                ) : (
                  <Button
                    css={contextMenuItemStyle}
                    icon={<FilePlusIcon css={contextMenuIconStyle} />}
                    variant="ghost"
                    disabled={!hasChanges || isCommitting}
                    onClick={() =>
                      onStageClick(relativePath, isDirectory, hide)
                    }
                  >
                    {t("stage.changes")}
                  </Button>
                )}
              </>
            )}
          </div>
        );
      }}
    </AttributeContextMenu>
  );
};
