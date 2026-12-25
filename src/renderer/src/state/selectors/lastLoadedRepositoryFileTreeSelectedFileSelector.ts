// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreFileAction } from "@lore-vcs/sdk/types/enums";
import { createSelector, lruMemoize } from "@reduxjs/toolkit";
import { applyClassToHastLineRange } from "@renderer/utils/highlight/applyClassToHastLineRange";
import { computeCharsDiff } from "@renderer/utils/highlight/computeCharsDiff";
import { filePathToLanguage } from "@renderer/utils/highlight/filePathToLanguage";
import {
  gitDiffParse,
  isInsert,
  isModified,
  isNormal,
} from "@renderer/utils/highlight/gitDiffParse";
import {
  MATCH_NEWLINES,
  highlightToHastLines,
} from "@renderer/utils/highlight/highlightToHastLines";
import { lineRangesFromCharDiffs } from "@renderer/utils/highlight/lineRangesFromCharDiffs";
import { isSupportedImage } from "@renderer/utils/isSupportedImage";
import { previewText } from "@renderer/utils/previewText";

import { fileTreeSelectedPathSelector } from "./fileTreeSelectedPathSelector";
import { lastLoadedRepositorySelectedFileStatusSelector } from "./lastLoadedRepositorySelectedFileStatusSelector";
import { lastLoadedRepositorySelector } from "./lastLoadedRepositorySelector";

import type { RootState } from "../store";
import type { Change } from "@renderer/utils/highlight/gitDiffParse";
import type { HighlightLine } from "@renderer/utils/highlight/highlightToHastLines";
import type { UassetPreview } from "@shared/fs";
import type { DeleteChange } from "gitdiff-parser";

// Parsed patches and decorated lines can each retain an entire source file.
const PREVIEW_HISTORY = 4;

// Even if some of these are unused, they are split into separate selectors to better leverage
// memoization in a "compartmentalized" way, where selectors are recomputed at different rates
export const lastLoadedRepositoryRevisionSelector = createSelector(
  lastLoadedRepositorySelector,
  (repo) => repo?.statusRevision.revisionLocal ?? ""
);

export const selectedFileContentSelector = createSelector(
  [
    (s: RootState) => s.filesTree.files,
    lastLoadedRepositoryRevisionSelector,
    fileTreeSelectedPathSelector,
  ],
  (filesByRev, revision, path) => {
    if (!revision || !path) return null;
    // A first load has an empty placeholder, not a real empty file. Wait
    // for bytes before mounting the comparison and measuring its rows.
    const entry = filesByRev[revision]?.[path];
    return entry?.isLoading ? null : (entry?.file.content ?? null);
  }
);

export const selectedFileIsBinarySelector = createSelector(
  [
    (s: RootState) => s.filesTree.files,
    lastLoadedRepositoryRevisionSelector,
    fileTreeSelectedPathSelector,
    lastLoadedRepositorySelectedFileStatusSelector,
  ],
  (filesByRev, revision, path, fileStatus) => {
    if (!revision || !path) return false;
    const entry = filesByRev[revision]?.[path];
    if (!entry) return false;
    if (entry.file.isBinary) return true;
    // Main can only sniff a file it can read; one missing on disk (deleted)
    // reports isBinary:false, so sniff the patch for NUL bytes instead of
    // rendering it as text. Conflicts are left to their own view.
    return (
      !entry.file.byteLength &&
      !fileStatus?.flagConflict &&
      !!entry.fileDiffData?.patch?.includes("\0")
    );
  }
);

export const selectedFileByteLengthSelector = createSelector(
  [
    (s: RootState) => s.filesTree.files,
    lastLoadedRepositoryRevisionSelector,
    fileTreeSelectedPathSelector,
  ],
  (filesByRev, revision, path) => {
    if (!revision || !path) return 0;
    const file = filesByRev[revision]?.[path]?.file;
    return file?.size ?? file?.byteLength ?? 0;
  }
);

const selectedFileUassetPreviewSelector = createSelector(
  [
    (s: RootState) => s.filesTree.files,
    lastLoadedRepositoryRevisionSelector,
    fileTreeSelectedPathSelector,
  ],
  (filesByRev, revision, path) => {
    if (!revision || !path) return null;
    return filesByRev[revision]?.[path]?.file.uassetPreview ?? null;
  }
);

const selectedFileIsTooLargeToPreviewSelector = createSelector(
  [
    (s: RootState) => s.filesTree.files,
    lastLoadedRepositoryRevisionSelector,
    fileTreeSelectedPathSelector,
  ],
  (filesByRev, revision, path) =>
    !!(
      revision &&
      path &&
      filesByRev[revision]?.[path]?.file.isTooLargeToPreview
    )
);

const selectedFileExceedsForceLoadLimitSelector = createSelector(
  [
    (s: RootState) => s.filesTree.files,
    lastLoadedRepositoryRevisionSelector,
    fileTreeSelectedPathSelector,
  ],
  (filesByRev, revision, path) =>
    !!(
      revision &&
      path &&
      filesByRev[revision]?.[path]?.file.exceedsForceLoadLimit
    )
);

export const selectedFileTextContentSelector = createSelector(
  [selectedFileContentSelector, selectedFileIsBinarySelector],
  (content, isBinary) => {
    if (!content || isBinary) return null;

    return previewText(content);
  }
);

export const selectedFileDiffEventDataSelector = createSelector(
  [
    (s: RootState) => s.filesTree.files,
    lastLoadedRepositoryRevisionSelector,
    fileTreeSelectedPathSelector,
  ],
  (filesByRev, revision, path) => {
    if (!revision || !path) return null;
    return filesByRev[revision]?.[path]?.fileDiffData ?? null;
  }
);

export const selectedFileChangesAreLoadingSelector = createSelector(
  [
    (s: RootState) => s.filesTree.files,
    lastLoadedRepositoryRevisionSelector,
    fileTreeSelectedPathSelector,
  ],
  (filesByRev, revision, path) => {
    if (!revision || !path) return false;
    return !!filesByRev[revision]?.[path]?.isDiffLoading;
  }
);

export const selectedFileDiffIsLoadingSelector = createSelector(
  [
    (s: RootState) => s.filesTree.files,
    lastLoadedRepositoryRevisionSelector,
    fileTreeSelectedPathSelector,
    lastLoadedRepositorySelectedFileStatusSelector,
    lastLoadedRepositorySelector,
    (s: RootState) => s.submitFlow.conflictOriginalContents,
    (s: RootState) => s.submitFlow.conflictInitialized,
  ],
  (
    filesByRev,
    revision,
    path,
    fileStatus,
    repository,
    originalContents,
    initialized
  ) => {
    if (!revision || !path) return false;
    const fileEntry = filesByRev[revision]?.[path];
    // Callers show a spinner only when there is nothing to show yet, so
    // counting the diff keeps one up for files whose view needs it (deleted).
    if (fileEntry?.isLoading || fileEntry?.isDiffLoading) return true;

    const isBinary = fileEntry?.file.isBinary;

    // A conflict text file isn't ready until backed up (empty = uninitialized);
    // delete/modify conflicts have no markers, so initConflictFile records
    // conflictInitialized instead. Images are excluded — served via protocol,
    // they never run initConflictFile and report isBinary:false.
    if (
      fileStatus?.flagConflict &&
      !isBinary &&
      !isSupportedImage(fileStatus.path) &&
      repository &&
      !originalContents[repository.id]?.[fileStatus.path] &&
      !initialized[repository.id]?.[fileStatus.path]
    ) {
      return true;
    }

    return false;
  }
);

const selectedFileActionSelector = createSelector(
  [lastLoadedRepositorySelectedFileStatusSelector],
  (status) => status?.action ?? null
);

const highlightedLinesSelector = createSelector(
  [fileTreeSelectedPathSelector, selectedFileTextContentSelector],
  (path, content) => {
    const language = filePathToLanguage(path);
    const data = highlightToHastLines(language, content ?? "");
    return {
      language: data.language,
      highlightedHastLines: data.hast,
    };
  },
  {
    memoize: lruMemoize,
    memoizeOptions: { maxSize: PREVIEW_HISTORY },
  }
);

export const parsedDiffSelector = createSelector(
  [
    lastLoadedRepositoryRevisionSelector,
    fileTreeSelectedPathSelector,
    selectedFileDiffEventDataSelector,
    selectedFileIsBinarySelector,
  ],
  (revision, path, diffEventData, isBinary): Change[] | null => {
    // Never text-diff images; a deleted image loads as isBinary:false and would
    // otherwise be parsed + highlighted line-by-line, freezing the UI.
    if (
      !revision ||
      !path ||
      !diffEventData?.patch ||
      isBinary ||
      isSupportedImage(path)
    )
      return null;
    const diffText =
      `diff --git a${path} b${path}\n${diffEventData.patch}`.replace(
        /\n(?=\n)/g,
        "\n "
      );
    try {
      return gitDiffParse(diffText).output;
    } catch {
      throw Error(`Error when parsing the diff for file ${path}`);
    }
  },
  {
    memoize: lruMemoize,
    memoizeOptions: { maxSize: PREVIEW_HISTORY },
  }
);

type DeletedRow = {
  kind: "deleted";
  content: string;
  lineNumber: number;
  hast: HighlightLine;
  conflictBlockIndex?: number;
};

type LineRow = {
  kind: "line";
  lineNumber: number;
  isInsert: boolean;
  isAddition?: boolean;
  hast: HighlightLine;
  conflictBlockIndex?: number;
};

type SpacerRow = {
  kind: "spacer";
  hast: HighlightLine;
  conflictBlockIndex?: number;
  isBlockPadding?: boolean;
};

export type RowItem = DeletedRow | LineRow | SpacerRow;

// Character diffs are quadratic in the worst case; past this many characters
// on a modified line pair the line is shown changed without word highlights.
export const MAX_WORD_DIFF_CHARS = 10_000;

const buildRowsCore = (params: {
  language: string | undefined;
  highlightedHastLines: HighlightLine[];
  parsedDiff: Change[] | null;
  action: LoreFileAction | null;
  content: string | null;
}): RowItem[] => {
  const { language, highlightedHastLines, parsedDiff, action, content } =
    params;
  const lineCount = highlightedHastLines.length;

  if (!parsedDiff) {
    if (action === LoreFileAction.ADD) {
      return Array.from({ length: lineCount }, (_, i) => ({
        kind: "line",
        lineNumber: i + 1,
        isInsert: true,
        hast: highlightedHastLines[i] ?? [],
      }));
    }

    if (action === LoreFileAction.DELETE) {
      const deletedHast = highlightToHastLines(language, content ?? "").hast;
      return Array.from({ length: deletedHast.length }, (_, i) => ({
        kind: "deleted",
        lineNumber: i + 1,
        content: "",
        hast: deletedHast[i] ?? [],
      }));
    }

    return Array.from({ length: lineCount }, (_, i) => ({
      kind: "line",
      lineNumber: i + 1,
      isInsert: false,
      hast: highlightedHastLines[i] ?? [],
    }));
  }

  const isLineInserted: Record<number, true> = {};
  const deletedBefore: Record<number, DeletedRow[]> = {};

  // Plain deleted lines are highlighted per anchor block after the loop: once
  // per line ran highlightAuto per line on unmapped languages, and a deleted
  // file's patch is nothing but deleted lines.
  const blockDeleted: Record<number, DeletedRow[]> = {};

  const pushDeleted = (
    targetNewLine: number,
    delContent: string,
    oldLn: number | undefined,
    highlightNow: boolean
  ) => {
    const key = targetNewLine ?? lineCount + 1;
    const deletedHast = highlightNow
      ? ((highlightToHastLines(language, `${delContent}\n`).hast[0] ??
          []) as HighlightLine)
      : [];

    deletedBefore[key] ??= [];
    const row: DeletedRow = {
      kind: "deleted",
      lineNumber: oldLn ?? 0,
      content: delContent,
      hast: deletedHast,
    };
    deletedBefore[key].push(row);
    if (!highlightNow) (blockDeleted[key] ??= []).push(row);

    return deletedBefore[key];
  };

  // Anchor of each delete: the next change that has a line in the new file.
  // One backward pass; scanning forward from every delete was quadratic in a
  // run of deletes.
  const followingAnchor: (number | null)[] = new Array(parsedDiff.length);
  let nextAnchor: number | null = null;
  for (let j = parsedDiff.length - 1; j >= 0; j--) {
    followingAnchor[j] = nextAnchor;
    const c = parsedDiff[j];
    if (isNormal(c) || isModified(c)) nextAnchor = c.newLineNumber;
    else if (isInsert(c)) nextAnchor = c.lineNumber;
  }

  // Pre-scan: find the first newLineNumber for each contiguous run of 2+
  // modified changes so their deleted rows can be grouped before the first
  // insert instead of interleaved one-by-one.
  const modifiedGroupAnchor: Record<number, number> = {};
  for (let i = 0; i < parsedDiff.length; i++) {
    const c = parsedDiff[i];
    if (!isModified(c)) continue;
    // Count contiguous modified changes starting at i
    let runEnd = i + 1;
    while (runEnd < parsedDiff.length && isModified(parsedDiff[runEnd])) {
      runEnd++;
    }
    const runLen = runEnd - i;
    if (runLen >= 2) {
      const anchor = c.newLineNumber;
      for (let j = i; j < runEnd; j++) {
        modifiedGroupAnchor[j] = anchor;
      }
    }
    // Skip past the run (the outer loop will increment i past it)
    i = runEnd - 1;
  }

  for (let i = 0; i < parsedDiff.length; i++) {
    const change = parsedDiff[i];

    if (change.type === "insert") {
      isLineInserted[change.lineNumber] = true;
    } else if (change.type === "modified") {
      isLineInserted[change.newLineNumber] = true;

      // For contiguous runs of modified changes, anchor all deletes to the
      // first line of the run so they appear grouped before the inserts.
      const anchor = modifiedGroupAnchor[i] ?? change.newLineNumber;
      const deletedArr = pushDeleted(
        anchor,
        change.oldContent,
        change.oldLineNumber,
        true
      );
      const delRow = deletedArr[deletedArr.length - 1];

      if (
        change.oldContent.length + change.newContent.length >
        MAX_WORD_DIFF_CHARS
      ) {
        continue;
      }
      const diffs = computeCharsDiff(change.oldContent, change.newContent);

      const addedRanges = lineRangesFromCharDiffs(diffs.new, "added");
      for (const addedRange of addedRanges) {
        highlightedHastLines[change.newLineNumber - 1] =
          applyClassToHastLineRange(
            highlightedHastLines[change.newLineNumber - 1],
            addedRange,
            "diff-add"
          );
      }

      const removedRanges = lineRangesFromCharDiffs(diffs.old, "removed");
      for (const removedRange of removedRanges) {
        delRow.hast = applyClassToHastLineRange(
          delRow.hast,
          removedRange,
          "diff-rem"
        );
      }
    } else if (change.type === "delete") {
      pushDeleted(
        followingAnchor[i] ?? lineCount + 1,
        (change as DeleteChange).content,
        change.lineNumber,
        false
      );
    }
  }

  for (const key in blockDeleted) {
    const block = blockDeleted[key];
    const hast = highlightToHastLines(
      language,
      `${block.map((row) => row.content.split(MATCH_NEWLINES)[0]).join("\n")}\n`
    ).hast;
    block.forEach((row, index) => {
      row.hast = (hast[index] ?? []) as HighlightLine;
    });
  }

  const rows: RowItem[] = [];
  for (let i = 0; i < lineCount; i++) {
    const newLine = i + 1;
    const deletedRowsBefore = deletedBefore[newLine];
    if (deletedRowsBefore) for (const row of deletedRowsBefore) rows.push(row);

    rows.push({
      kind: "line",
      lineNumber: newLine,
      isInsert: !!isLineInserted[newLine],
      hast: highlightedHastLines[i] ?? [],
    });
  }

  const eofDeletedRows = deletedBefore[lineCount + 1];
  if (eofDeletedRows) for (const row of eofDeletedRows) rows.push(row);

  return rows;
};

export const buildRowsFromParsedDiff = (params: {
  path: string;
  content: string;
  parsedDiff: Change[] | null;
}): { rows: RowItem[]; rowsCount: number } => {
  const { path, content, parsedDiff } = params;
  const language = filePathToLanguage(path);
  const { hast: highlightedHastLines } = highlightToHastLines(
    language,
    content
  );
  const rows = buildRowsCore({
    language,
    highlightedHastLines,
    parsedDiff,
    action: null,
    content,
  });
  return { rows, rowsCount: highlightedHastLines.length };
};

export const fileRowsSelector = createSelector(
  [
    highlightedLinesSelector,
    parsedDiffSelector,
    selectedFileActionSelector,
    selectedFileTextContentSelector,
  ],
  (
    { language, highlightedHastLines },
    parsedDiff,
    action,
    content
  ): RowItem[] => {
    return buildRowsCore({
      language,
      highlightedHastLines,
      parsedDiff,
      action,
      content,
    });
  },
  {
    memoize: lruMemoize,
    memoizeOptions: { maxSize: PREVIEW_HISTORY },
  }
);

export type FilesTreeFile = {
  path: string;
  revision: string;
  content: ArrayBuffer | null;
  parsedDiff: Change[] | null;
  rows: RowItem[];
  rowsCount: number;
  isBinary: boolean;
  byteLength: number;
  uassetPreview?: UassetPreview | null;
  isTooLargeToPreview?: boolean;
  exceedsForceLoadLimit?: boolean;
};

export const lastLoadedRepositoryFileTreeSelectedFileSelector = createSelector(
  [
    lastLoadedRepositoryRevisionSelector,
    fileTreeSelectedPathSelector,
    selectedFileContentSelector,
    parsedDiffSelector,
    fileRowsSelector,
    selectedFileIsBinarySelector,
    selectedFileByteLengthSelector,
    selectedFileUassetPreviewSelector,
    selectedFileIsTooLargeToPreviewSelector,
    selectedFileExceedsForceLoadLimitSelector,
  ],
  (
    revision,
    path,
    content,
    parsedDiff,
    rows,
    isBinary,
    byteLength,
    uassetPreview,
    isTooLargeToPreview,
    exceedsForceLoadLimit
  ) => {
    if (!revision || !path) {
      return null;
    }

    return {
      revision,
      path,
      content,
      rowsCount: Math.max(parsedDiff?.length ?? 0, rows.length),
      parsedDiff,
      rows,
      isBinary,
      byteLength,
      uassetPreview,
      isTooLargeToPreview,
      exceedsForceLoadLimit,
    } as FilesTreeFile;
  }
);
