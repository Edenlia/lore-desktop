// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  Button,
  CodeIcon,
  FileIcon,
  ProgressIndicator,
  Segment,
  SegmentedControl,
  Text,
  themeVars,
} from "@epicgames/eds-react";
import { LoreFileAction } from "@lore-vcs/sdk/types/enums";
import { FilePathBreadcrumbsConnected } from "@renderer/components/connected/FilePathBreadcrumbsConnected";
import { FilesTreeBinaryFileConnected } from "@renderer/components/connected/FilesTreeBinaryFileConnected";
import { FilesTreeBinaryFile } from "@renderer/components/FilesTreeBinaryFile";
import { FilesTreeConflictingBinaryFile } from "@renderer/components/FilesTreeConflictingBinaryFile";
import { FilesTreeConflictingImageFile } from "@renderer/components/FilesTreeConflictingImageFile";
import { FilesTreeConflictingTextFile } from "@renderer/components/FilesTreeConflictingTextFile/FilesTreeConflictingTextFile";
import { FilesTreeImageFile } from "@renderer/components/FilesTreeImageFile";
import {
  FilesTreeMarkdownFile,
  MAX_MARKDOWN_PREVIEW_CHARS,
} from "@renderer/components/FilesTreeMarkdownFile";
import { FilesTreeTextFile } from "@renderer/components/FilesTreeTextFile";
import { WorkingComparison } from "@renderer/components/WorkingComparison";
import { getActiveOperation } from "@renderer/observability/activeOperations";
import { useFirstVisible } from "@renderer/observability/useFirstVisible";
import {
  useAppDispatch,
  useAppSelector,
  useAppStore,
} from "@renderer/state/hooks";
import { markResolvedIfAllBlocksChosen } from "@renderer/state/middlewares/conflictFileWriteMiddleware";
import {
  invalidateFileWrites,
  setEditorDirty,
} from "@renderer/state/middlewares/conflictFileWriteQueue";
import { blockConflictResolutionSelector } from "@renderer/state/selectors/blockConflictResolutionSelector";
import { conflictResolutionSelector } from "@renderer/state/selectors/conflictResolutionSelector";
import { fileTreeSelectedPathSelector } from "@renderer/state/selectors/fileTreeSelectedPathSelector";
import { incomingBranchAtRevisionSelector } from "@renderer/state/selectors/incomingBranchSelector";
import {
  buildRowsFromParsedDiff,
  lastLoadedRepositoryFileTreeSelectedFileSelector,
  selectedFileChangesAreLoadingSelector,
  selectedFileDiffIsLoadingSelector,
} from "@renderer/state/selectors/lastLoadedRepositoryFileTreeSelectedFileSelector";
import { lastLoadedRepositorySelectedFileStatusSelector } from "@renderer/state/selectors/lastLoadedRepositorySelectedFileStatusSelector";
import {
  lastLoadedRepositoryBranchNameSelector,
  lastLoadedRepositoryIdSelector,
  lastLoadedRepositoryRepositoryPathSelector,
  lastLoadedRepositoryRevisionLocalSelector,
} from "@renderer/state/selectors/lastLoadedRepositorySelector";
import { manuallyEditedBlocksSelector } from "@renderer/state/selectors/manuallyEditedBlocksSelector";
import { selectedFileConflictBinaryFilesSelector } from "@renderer/state/selectors/selectedFileConflictBinaryFilesSelector";
import {
  conflictEditedContentSelector,
  selectedFileConflictMergedResultSelector,
} from "@renderer/state/selectors/selectedFileConflictMergedResultSelector";
import { selectedFileConflictResolvedRowsSelector } from "@renderer/state/selectors/selectedFileConflictResolvedRowsSelector";
import {
  clearBlockResolution,
  setAllBlockConflictResolutions,
  setBlockConflictResolution,
  setBlockManuallyEdited,
  setConflictEditedContent,
  setConflictResolution,
  setConflictResultFileSize,
} from "@renderer/state/slices/submitFlowSlice";
import { spacing } from "@renderer/theme/spacing";
import { centeredBoxStyle } from "@renderer/theme/styles";
import { decodeWithBom } from "@renderer/utils/decodeWithBom";
import { isSupportedImage } from "@renderer/utils/isSupportedImage";
import {
  hasNoPreciseExtension,
  isSupportedMarkdown,
} from "@renderer/utils/isSupportedMarkdown";
import { utf8ByteLength } from "@renderer/utils/utf8ByteLength";
import {
  BlockResolutionChoice,
  ConflictResolutionSide,
} from "@shared/conflicts";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import type { CssProps } from "@renderer/theme/styles";
import type React from "react";

enum FileViewMode {
  CODE = "code",
  RENDERED = "rendered",
}

// Preview-only files have no Code toggle, so one too large to render as
// Markdown falls back to the text view instead of a notice it cannot act on.
// A buffer's byteLength is an upper bound on its decoded UTF-8 length, so the
// check needs no decode.
const exceedsMarkdownPreview = (content: ArrayBuffer | string): boolean =>
  (typeof content === "string" ? content.length : content.byteLength) >
  MAX_MARKDOWN_PREVIEW_CHARS;

const containerStyle: CssProps = {
  height: "100%",
  width: "100%",
  display: "flex",
  flexDirection: "column",
  padding: spacing(2, 2, 2, 2),
  gap: spacing(),
};

const containerConflictStyle: CssProps = {
  overflow: "hidden",
};

const frameStyle: CssProps = {
  display: "flex",
  flexDirection: "column",
  flex: 1,
  minHeight: 0,
  border: `1px solid ${themeVars.color.border.subtle}`,
  borderRadius: themeVars.size.borderRadius[4],
  overflow: "hidden",
};

const frameContentStyle: CssProps = {
  flex: 1,
  minHeight: 0,
  overflow: "auto",
  contain: "strict",
  willChange: "scroll-position",
};

const frameHeaderStyle: CssProps = {
  display: "flex",
  alignItems: "center",
  flexShrink: 0,
  height: "36px",
  padding: spacing(0, 2),
  background: themeVars.color.background.default,
  borderBottom: `1px solid ${themeVars.color.border.subtle}`,
};

const changesLoadingStyle: CssProps = {
  marginLeft: "auto",
};

const noFileWrapperStyle: CssProps = {
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  height: "100%",
  width: "100%",
  padding: spacing(2),
};

const contentBoxStyle: CssProps = {
  height: "100%",
};

export interface IFilesTreeFileConnectedProps {
  resolveConflicts?: boolean;
  compare?: boolean;
}

export const FilesTreeFileConnected = memo(
  ({
    resolveConflicts = false,
    compare = false,
  }: IFilesTreeFileConnectedProps) => {
    const [showDiff, setShowDiff] = useState(compare);
    const frameContentRef = useRef<HTMLDivElement>(null);
    const { t } = useTranslation();
    const dispatch = useAppDispatch();
    const store = useAppStore();
    const repositoryId = useAppSelector(lastLoadedRepositoryIdSelector);
    const repositoryPath = useAppSelector(
      lastLoadedRepositoryRepositoryPathSelector
    );
    const branchName = useAppSelector(lastLoadedRepositoryBranchNameSelector);
    const revisionLocal = useAppSelector(
      lastLoadedRepositoryRevisionLocalSelector
    );
    const filePath = useAppSelector(fileTreeSelectedPathSelector);
    const file = useAppSelector(
      lastLoadedRepositoryFileTreeSelectedFileSelector
    );
    const fileTextConflict = useAppSelector(
      selectedFileConflictResolvedRowsSelector
    );
    const fileBinaryConflict = useAppSelector(
      selectedFileConflictBinaryFilesSelector
    );
    const fileStatus = useAppSelector(
      lastLoadedRepositorySelectedFileStatusSelector
    );
    const isLoading = useAppSelector(selectedFileDiffIsLoadingSelector);
    const changesAreLoading = useAppSelector(
      selectedFileChangesAreLoadingSelector
    );

    const conflictContentRevision = useAppSelector(
      (state) => state.submitFlow.conflictContentRevision
    );
    const storedResolution = useAppSelector((state) =>
      conflictResolutionSelector(
        state,
        repositoryId ?? "",
        fileStatus?.path ?? ""
      )
    );

    const blockResolutions = useAppSelector(blockConflictResolutionSelector);
    const mergedResult = useAppSelector(
      selectedFileConflictMergedResultSelector
    );
    const manuallyEditedBlocks = useAppSelector(manuallyEditedBlocksSelector);
    const conflictEditedContent = useAppSelector(conflictEditedContentSelector);

    // When a conflict is resolved with free-form edits the merged result
    // (built from block resolutions + base) omits the typed text. Build rows
    // from the edited content so the resolved view shows what's on disk.
    const conflictEditedRows = useMemo(
      () =>
        conflictEditedContent !== undefined
          ? buildRowsFromParsedDiff({
              path: filePath,
              content: conflictEditedContent,
              parsedDiff: null,
            })
          : null,
      [conflictEditedContent, filePath]
    );

    const conflictOriginalContent = useAppSelector(
      (state) =>
        state.submitFlow.conflictOriginalContents[repositoryId ?? ""]?.[
          fileStatus?.path ?? ""
        ]
    );

    // Current-deleted conflicts have no backup, only this flag.
    const conflictInitialized = useAppSelector(
      (state) =>
        state.submitFlow.conflictInitialized[repositoryId ?? ""]?.[
          fileStatus?.path ?? ""
        ] ?? false
    );

    const savedConflictResultFileSize = useAppSelector(
      (state) =>
        state.submitFlow.conflictResultFileSizes[repositoryId ?? ""]?.[
          fileStatus?.path ?? ""
        ]
    );

    // Fall back to a UTF-8 byte scan when no save has happened yet
    // (initial conflict display, before any resolution). Avoids displaying
    // 0 B and avoids the allocation cost of `TextEncoder().encode()`.
    const conflictResultFileSize = useMemo(() => {
      if (savedConflictResultFileSize !== undefined) {
        return savedConflictResultFileSize;
      }
      if (mergedResult) {
        return utf8ByteLength(mergedResult.content);
      }
      return 0;
    }, [savedConflictResultFileSize, mergedResult]);

    const incomingBranchAtRevision = useAppSelector((state) =>
      incomingBranchAtRevisionSelector(state, repositoryId ?? "")
    );

    const isMarkdown = useMemo(
      () => (filePath ? isSupportedMarkdown(filePath) : false),
      [filePath]
    );

    // No precise extension (e.g. DCO): preview-only, toggle disabled, no gutter.
    const noPreciseExtension = useMemo(
      () => (filePath ? hasNoPreciseExtension(filePath) : false),
      [filePath]
    );

    const [viewMode, setViewMode] = useState<FileViewMode>(
      FileViewMode.RENDERED
    );

    useEffect(() => {
      setViewMode(FileViewMode.RENDERED);
    }, [filePath]);

    // Lore may clear flagConflict once we overwrite the on-disk markers, but
    // we're still resolving while a backup (markered) or the initialised flag
    // (current-deleted) exists.
    const hasConflict =
      (fileStatus?.flagConflict ?? false) ||
      conflictOriginalContent !== undefined ||
      conflictInitialized;

    const selectedConflictValue = useMemo(() => {
      if (storedResolution !== ConflictResolutionSide.INDETERMINATE) {
        return storedResolution;
      }
      if (fileStatus?.flagConflictMine) {
        return ConflictResolutionSide.OURS;
      }
      if (fileStatus?.flagConflictTheirs) {
        return ConflictResolutionSide.THEIRS;
      }
      return ConflictResolutionSide.INDETERMINATE;
    }, [
      storedResolution,
      fileStatus?.flagConflictMine,
      fileStatus?.flagConflictTheirs,
    ]);

    const onConflictSelectedChange = useCallback(
      (value: ConflictResolutionSide) => {
        if (!repositoryId || !fileStatus?.path) return;

        dispatch(
          setConflictResolution({
            repositoryId,
            filePath: fileStatus.path,
            resolution: value,
          })
        );
      },
      [dispatch, repositoryId, fileStatus?.path]
    );

    const handleBlockAction = useCallback(
      (blockIndex: number, choice: BlockResolutionChoice) => {
        if (!repositoryId || !fileStatus?.path || !fileTextConflict) return;

        dispatch(
          setBlockConflictResolution({
            repositoryId,
            filePath: fileStatus.path,
            blockIndex,
            choice,
            totalBlocks: fileTextConflict.conflictBlocks.length,
          })
        );
      },
      [dispatch, repositoryId, fileStatus?.path, fileTextConflict]
    );

    const handleAcceptAllCurrent = useCallback(() => {
      if (!repositoryId || !fileStatus?.path || !fileTextConflict) return;

      dispatch(
        setAllBlockConflictResolutions({
          repositoryId,
          filePath: fileStatus.path,
          choice: BlockResolutionChoice.ACCEPT_CURRENT,
          totalBlocks: fileTextConflict.conflictBlocks.length,
          invalidateManualResolution: true,
        })
      );
    }, [dispatch, repositoryId, fileStatus?.path, fileTextConflict]);

    const handleAcceptAllIncoming = useCallback(() => {
      if (!repositoryId || !fileStatus?.path || !fileTextConflict) return;

      dispatch(
        setAllBlockConflictResolutions({
          repositoryId,
          filePath: fileStatus.path,
          choice: BlockResolutionChoice.ACCEPT_INCOMING,
          totalBlocks: fileTextConflict.conflictBlocks.length,
          invalidateManualResolution: true,
        })
      );
    }, [dispatch, repositoryId, fileStatus?.path, fileTextConflict]);

    const handleAcceptCurrentDeletion = useCallback(() => {
      if (!repositoryId || !fileStatus?.path) return;

      dispatch(
        setConflictResolution({
          repositoryId,
          filePath: fileStatus.path,
          resolution: ConflictResolutionSide.OURS,
        })
      );
    }, [dispatch, repositoryId, fileStatus?.path]);

    const handleAcceptIncomingAfterDeletion = useCallback(() => {
      if (!repositoryId || !fileStatus?.path) return;

      dispatch(
        setConflictResolution({
          repositoryId,
          filePath: fileStatus.path,
          resolution: ConflictResolutionSide.THEIRS,
        })
      );
    }, [dispatch, repositoryId, fileStatus?.path]);

    // Revert an accepted delete/modify resolution back to the unresolved state.
    const handleUndoDelete = useCallback(() => {
      if (!repositoryId || !fileStatus?.path) return;

      dispatch(
        setConflictResolution({
          repositoryId,
          filePath: fileStatus.path,
          resolution: ConflictResolutionSide.INDETERMINATE,
        })
      );
    }, [dispatch, repositoryId, fileStatus?.path]);

    const currentBranchAtRevision = useMemo(() => {
      if (!branchName || !revisionLocal) return null;
      const shortRevision = revisionLocal.slice(0, 7);
      return `${branchName}@${shortRevision}`;
    }, [branchName, revisionLocal]);

    // Label the Result with the accepted side's branch (incoming when THEIRS).
    const resultBranchAtRevision =
      storedResolution === ConflictResolutionSide.THEIRS
        ? incomingBranchAtRevision
        : currentBranchAtRevision;

    const handleBlockManuallyEdited = useCallback(
      (blockIndex: number) => {
        if (!repositoryId || !fileStatus?.path) return;

        dispatch(
          setBlockManuallyEdited({
            repositoryId,
            filePath: fileStatus.path,
            blockIndex,
          })
        );
      },
      [dispatch, repositoryId, fileStatus?.path]
    );

    const handleBlockResetToBase = useCallback(
      (blockIndex: number) => {
        if (!repositoryId || !fileStatus?.path) return;

        dispatch(
          clearBlockResolution({
            repositoryId,
            filePath: fileStatus.path,
            blockIndex,
          })
        );
      },
      [dispatch, repositoryId, fileStatus?.path]
    );

    const handleContentEdited = useCallback(() => {
      if (!repositoryId || !fileStatus?.path) return;
      // Pending block saves no longer represent the editor content.
      invalidateFileWrites(repositoryId, fileStatus.path);
      setEditorDirty(repositoryId, fileStatus.path, true);
      if (storedResolution === ConflictResolutionSide.INDETERMINATE) return;

      dispatch(
        setConflictResolution({
          repositoryId,
          filePath: fileStatus.path,
          resolution: ConflictResolutionSide.INDETERMINATE,
        })
      );
    }, [dispatch, repositoryId, fileStatus?.path, storedResolution]);

    const handleContentSaved = useCallback(
      (
        savedContent: string,
        size: number,
        isLatest: boolean,
        saved: { repositoryId: string; filePath: string }
      ) => {
        // Key by the file that was written, not the one now displayed.
        const { repositoryId: savedRepositoryId, filePath: savedPath } = saved;
        dispatch(
          setConflictEditedContent({
            repositoryId: savedRepositoryId,
            filePath: savedPath,
            content: savedContent,
          })
        );
        dispatch(
          setConflictResultFileSize({
            repositoryId: savedRepositoryId,
            filePath: savedPath,
            size,
          })
        );
        // The latest save wrote the exact block choices, so it finalizes them
        // even when it superseded the middleware's own save.
        if (isLatest) {
          markResolvedIfAllBlocksChosen(store, savedRepositoryId, savedPath);
        }
      },
      [dispatch, store]
    );

    const cleanFile = useMemo(
      () =>
        file?.content &&
        fileStatus &&
        !hasConflict &&
        !showDiff &&
        !file.isBinary
          ? buildRowsFromParsedDiff({
              path: filePath,
              content: decodeWithBom(file.content),
              parsedDiff: null,
            })
          : null,
      [file, fileStatus, hasConflict, showDiff, filePath]
    );
    const nothingToShow =
      (!file || (!file.content && !file.rowsCount && !file.isBinary)) &&
      !(hasConflict && (fileTextConflict || fileBinaryConflict));

    const selectFileOperation = getActiveOperation("selectFile");
    const isImageFile = isSupportedImage(file?.path ?? filePath);
    const isConflictImage = isImageFile && hasConflict && !!fileBinaryConflict;
    // Content-committed, not rows-rendered: the virtualiser exposes no range
    // callback. A plain image marks on its own onLoad instead.
    useFirstVisible(
      selectFileOperation,
      !nothingToShow && !isLoading && (!isImageFile || isConflictImage)
    );
    const onImageLoad = useCallback(
      () => selectFileOperation?.markFirstVisible(false),
      [selectFileOperation]
    );

    // Spinner only on the initial load; keep the view up during a background
    // refetch so it doesn't flash out to a spinner and back.
    if (isLoading && nothingToShow) {
      return (
        <div css={[centeredBoxStyle, contentBoxStyle]}>
          <ProgressIndicator label={t("filesTree.files.loading")} />
        </div>
      );
    }

    if (nothingToShow) {
      return (
        <div css={noFileWrapperStyle}>
          <Text variant="headingSM">{t("filesTree.files.no-selected")}</Text>
        </div>
      );
    }

    let content: React.ReactNode;
    let isConflictView = false;
    let isImageView = false;

    const resolvedSide =
      selectedConflictValue === ConflictResolutionSide.OURS
        ? ("ours" as const)
        : selectedConflictValue === ConflictResolutionSide.THEIRS
          ? ("theirs" as const)
          : null;

    // Deletion accepted: keep the panels (dimmed) with a marked-for-delete banner.
    const isMarkedForDelete =
      (!!fileTextConflict?.isCurrentFileDeleted &&
        storedResolution === ConflictResolutionSide.OURS) ||
      (!!fileTextConflict?.isIncomingFileDeleted &&
        storedResolution === ConflictResolutionSide.THEIRS);

    // Keep the conflict view while resolving; collapse to the resolved view only
    // when browsing (and never for marked-for-delete).
    const isResolved =
      !isMarkedForDelete &&
      !resolveConflicts &&
      (!!resolvedSide || storedResolution === ConflictResolutionSide.MANUAL);

    const canCompare =
      (compare || fileStatus || Boolean(file?.parsedDiff?.length)) &&
      !hasConflict &&
      !isImageFile &&
      file &&
      !file.isBinary &&
      !file.isTooLargeToPreview;
    if (canCompare && showDiff) {
      content = (
        <WorkingComparison
          key={JSON.stringify([repositoryId, file.revision, filePath])}
          file={file}
          path={fileStatus?.fromPath || fileStatus?.path || filePath.slice(1)}
          action={fileStatus?.action}
        />
      );
    } else if (isImageFile) {
      isImageView = true;
      if (hasConflict && fileBinaryConflict) {
        if (isResolved) {
          content = (
            <FilesTreeImageFile
              repositoryPath={repositoryPath ?? ""}
              filePath={filePath}
              variant={resolvedSide === "theirs" ? "theirs" : undefined}
              byteLength={file?.byteLength ?? 0}
            />
          );
        } else {
          isConflictView = true;
          content = (
            <FilesTreeConflictingImageFile
              repositoryPath={repositoryPath ?? ""}
              filePath={filePath}
              selectedValue={selectedConflictValue}
              onChange={onConflictSelectedChange}
              isSelectable={resolveConflicts}
              currentBranchAtRevision={currentBranchAtRevision}
              incomingBranchAtRevision={incomingBranchAtRevision}
              byteLength={file?.byteLength ?? 0}
            />
          );
        }
      } else {
        content = (
          <FilesTreeImageFile
            repositoryPath={repositoryPath ?? ""}
            filePath={filePath}
            byteLength={file?.byteLength ?? 0}
            onLoad={onImageLoad}
          />
        );
      }
    } else if (file?.isBinary) {
      if (hasConflict && fileBinaryConflict) {
        if (isResolved) {
          content = (
            <FilesTreeBinaryFile
              filePath={filePath}
              file={
                resolvedSide === "theirs" ? fileBinaryConflict.theirs : file
              }
            />
          );
        } else {
          isConflictView = true;
          content = (
            <FilesTreeConflictingBinaryFile
              filePath={filePath}
              oursFile={fileBinaryConflict.ours}
              theirsFile={fileBinaryConflict.theirs}
              selectedValue={selectedConflictValue}
              onChange={onConflictSelectedChange}
              isSelectable={resolveConflicts}
              currentBranchAtRevision={currentBranchAtRevision}
              incomingBranchAtRevision={incomingBranchAtRevision}
            />
          );
        }
      } else {
        content = (
          <FilesTreeBinaryFileConnected filePath={filePath} file={file} />
        );
      }
    } else {
      const isDeleted = fileStatus?.action === LoreFileAction.DELETE;
      // Deleted files have no on-disk content; use the deleted rows' text.
      const previewOnlyContent =
        noPreciseExtension && file
          ? isDeleted
            ? file.rows
                .filter((r) => r.kind === "deleted")
                .map((r) => r.content)
                .join("\n")
            : (file.content ?? "")
          : null;

      if (hasConflict && fileTextConflict) {
        if (isResolved) {
          if (resolvedSide) {
            content = (
              <FilesTreeTextFile
                filePath={filePath}
                file={fileTextConflict[resolvedSide]}
                scrollingRef={frameContentRef}
              />
            );
          } else if (conflictEditedRows ?? mergedResult) {
            content = (
              <FilesTreeTextFile
                filePath={filePath}
                file={(conflictEditedRows ?? mergedResult)!}
                scrollingRef={frameContentRef}
              />
            );
          }
        } else {
          isConflictView = true;
          content = (
            <FilesTreeConflictingTextFile
              filePath={filePath}
              fileConflict={fileTextConflict}
              blockResolutions={blockResolutions}
              onBlockAction={resolveConflicts ? handleBlockAction : undefined}
              onAcceptAllCurrent={
                resolveConflicts ? handleAcceptAllCurrent : undefined
              }
              onAcceptAllIncoming={
                resolveConflicts ? handleAcceptAllIncoming : undefined
              }
              isCurrentFileDeleted={fileTextConflict.isCurrentFileDeleted}
              isIncomingFileDeleted={fileTextConflict.isIncomingFileDeleted}
              onAcceptCurrentDeletion={
                resolveConflicts || isMarkedForDelete
                  ? handleAcceptCurrentDeletion
                  : undefined
              }
              onAcceptIncomingAfterDeletion={
                resolveConflicts || isMarkedForDelete
                  ? handleAcceptIncomingAfterDeletion
                  : undefined
              }
              isMarkedForDelete={isMarkedForDelete}
              onUndoDelete={handleUndoDelete}
              mergedResult={mergedResult}
              resultFileSize={conflictResultFileSize}
              showResult={resolveConflicts}
              currentBranchAtRevision={currentBranchAtRevision}
              incomingBranchAtRevision={incomingBranchAtRevision}
              resultBranchAtRevision={resultBranchAtRevision}
              manuallyEditedBlocks={manuallyEditedBlocks}
              onBlockManuallyEdited={handleBlockManuallyEdited}
              onContentEdited={handleContentEdited}
              onContentSaved={handleContentSaved}
              onBlockResetToBase={handleBlockResetToBase}
              conflictEditedContent={conflictEditedContent}
              conflictContentRevision={conflictContentRevision}
            />
          );
        }
      } else if (
        previewOnlyContent !== null &&
        !exceedsMarkdownPreview(previewOnlyContent)
      ) {
        let highlight: "deleted" | "added" | undefined;
        if (isDeleted) {
          highlight = "deleted";
        } else if (fileStatus?.action === LoreFileAction.ADD) {
          highlight = "added";
        }
        content = (
          <FilesTreeMarkdownFile
            content={previewOnlyContent}
            highlight={highlight}
            filePath={filePath}
            repositoryPath={repositoryPath ?? ""}
          />
        );
      } else if (
        isMarkdown &&
        !noPreciseExtension &&
        viewMode === FileViewMode.RENDERED &&
        file?.content
      ) {
        content = (
          <FilesTreeMarkdownFile
            content={file.content}
            filePath={filePath}
            repositoryPath={repositoryPath ?? ""}
          />
        );
      } else if (file) {
        content = (
          <FilesTreeTextFile
            filePath={filePath}
            file={cleanFile ?? file}
            scrollingRef={frameContentRef}
          />
        );
      }
    }

    return (
      <div css={[containerStyle, isConflictView && containerConflictStyle]}>
        {!isConflictView && <FilePathBreadcrumbsConnected />}
        {isConflictView ? (
          content
        ) : (
          <div css={frameStyle}>
            <div css={frameHeaderStyle}>
              {canCompare && (
                <div css={{ display: "flex", gap: 4, marginRight: 12 }}>
                  <Button
                    size="sm"
                    variant={showDiff ? "ghost" : "solid"}
                    aria-pressed={!showDiff}
                    onClick={() => setShowDiff(false)}
                  >
                    {t("compare.file")}
                  </Button>
                  <Button
                    size="sm"
                    variant={showDiff ? "solid" : "ghost"}
                    aria-pressed={showDiff}
                    onClick={() => setShowDiff(true)}
                  >
                    {t("compare.diff")}
                  </Button>
                </div>
              )}
              {isImageView && (
                <Text variant="uiMD">{filePath?.split("/").pop()}</Text>
              )}
              {isMarkdown && !(canCompare && showDiff) && (
                <SegmentedControl
                  value={noPreciseExtension ? FileViewMode.RENDERED : viewMode}
                  onChange={setViewMode}
                  disabled={noPreciseExtension}
                  size="sm"
                  layout="icon-only"
                  aria-label={t("filesTree.files.viewMode.label")}
                >
                  <Segment
                    value={FileViewMode.CODE}
                    label={t("filesTree.files.viewMode.code")}
                    icon={<CodeIcon size={16} />}
                    size="sm"
                  />
                  <Segment
                    value={FileViewMode.RENDERED}
                    label={t("filesTree.files.viewMode.rendered")}
                    icon={<FileIcon size={16} />}
                    size="sm"
                  />
                </SegmentedControl>
              )}
              {changesAreLoading && (
                <Text
                  css={changesLoadingStyle}
                  variant="uiSM"
                  color="secondary"
                  role="status"
                >
                  {t("filesTree.files.loadingChanges")}
                </Text>
              )}
            </div>
            <div ref={frameContentRef} css={frameContentStyle}>
              {content}
            </div>
          </div>
        )}
      </div>
    );
  }
);
