// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { Button, Text, themeVars } from "@epicgames/eds-react";
import { spacing } from "@renderer/theme/spacing";
import { lineToRoot } from "@renderer/utils/highlight/highlightToHastLines";
import {
  darkerGreen,
  darkerRed,
  lighterGreen,
  lighterRed,
} from "@renderer/utils/highlight/theme";
import { blockHeightHint, wrapPreviewRows } from "@renderer/utils/longLines";
import { BlockResolutionChoice, resolutionLabelKeys } from "@shared/conflicts";
import { toJsxRuntime } from "hast-util-to-jsx-runtime";
import { Fragment, memo, useCallback, useEffect, useMemo } from "react";
import { jsx, jsxs } from "react/jsx-runtime";
import { useTranslation } from "react-i18next";
import { Virtualizer } from "virtua";

import type {
  FilesTreeFile,
  RowItem,
} from "@renderer/state/selectors/lastLoadedRepositoryFileTreeSelectedFileSelector";
import type { CssProps } from "@renderer/theme/styles";
import type { BlockResolutions } from "@shared/conflicts";
import type { RefObject } from "react";

export type ConflictPanelSide = "current" | "incoming" | "result" | "base";

const fileContainerStyle: CssProps = {
  minHeight: "100%",
  display: "grid",
  columnGap: themeVars.size.dimension[12],
  whiteSpace: "pre-wrap",
  overflowWrap: "anywhere",
  lineHeight: 1.5,
  margin: 0,
  contain: "layout style paint",
  // No inherited letter-spacing (body adds 0.02em) so each glyph is exactly one
  // `ch` and the noWrap minWidth estimate holds.
  letterSpacing: "normal",
  color: themeVars.color.foreground.primary,
  backgroundRepeat: "no-repeat",
  ".diff-add": {
    background: lighterGreen,
  },
  ".diff-rem": {
    background: lighterRed,
  },
};

const rowStyle: CssProps = {
  display: "grid",
  gridAutoFlow: "column",
  columnGap: themeVars.size.dimension[12],
  alignItems: "start",
};

const indexStyle: CssProps = {
  color: themeVars.color.foreground.secondary,
  textAlign: "right",
  userSelect: "none",
  padding: spacing(0, 1),
  background: themeVars.color.background.elevated.medium,
  // Keep the gutter full-height on deleted rows (empty cell would collapse to 0).
  alignSelf: "stretch",
};

const conflictBlockHeaderStyle: CssProps = {
  display: "flex",
  gap: spacing(1),
  padding: spacing(0.5, 1),
  background: themeVars.color.background.elevated.low,
  fontSize: "11px",
  alignItems: "center",
};

const conflictBlockRowStyle: CssProps = {
  borderLeft: `2px solid ${themeVars.color.border.strong.default}`,
  borderRight: `2px solid ${themeVars.color.border.strong.default}`,
};

const conflictBlockFirstRowStyle: CssProps = {
  borderTop: `2px solid ${themeVars.color.border.strong.default}`,
  borderTopLeftRadius: 4,
  borderTopRightRadius: 4,
};

const conflictBlockLastRowStyle: CssProps = {
  borderBottom: `2px solid ${themeVars.color.border.strong.default}`,
  borderBottomLeftRadius: 4,
  borderBottomRightRadius: 4,
};

const resultPanelBlockRowStyle: CssProps = {
  borderLeft: "2px solid #e06c75",
  borderRight: "2px solid #e06c75",
};

const resultPanelBlockFirstRowStyle: CssProps = {
  borderTop: "2px solid #e06c75",
  borderTopLeftRadius: 4,
  borderTopRightRadius: 4,
};

const resultPanelBlockLastRowStyle: CssProps = {
  borderBottom: "2px solid #e06c75",
  borderBottomLeftRadius: 4,
  borderBottomRightRadius: 4,
};

const basePanelBlockRowStyle: CssProps = {
  borderLeft: `2px solid ${themeVars.color.border.subtle}`,
  borderRight: `2px solid ${themeVars.color.border.subtle}`,
};

const basePanelBlockFirstRowStyle: CssProps = {
  borderTop: `2px solid ${themeVars.color.border.subtle}`,
  borderTopLeftRadius: 4,
  borderTopRightRadius: 4,
};

const basePanelBlockLastRowStyle: CssProps = {
  borderBottom: `2px solid ${themeVars.color.border.subtle}`,
  borderBottomLeftRadius: 4,
  borderBottomRightRadius: 4,
};

// Ensure top/bottom borders aren't hidden by adjacent virtualized rows
const conflictBlockEdgeRowStyle: CssProps = {
  zIndex: 1,
};

const blockBorderResult = {
  row: resultPanelBlockRowStyle,
  first: resultPanelBlockFirstRowStyle,
  last: resultPanelBlockLastRowStyle,
};

const blockBorderBase = {
  row: basePanelBlockRowStyle,
  first: basePanelBlockFirstRowStyle,
  last: basePanelBlockLastRowStyle,
};

const blockBorderDefault = {
  row: conflictBlockRowStyle,
  first: conflictBlockFirstRowStyle,
  last: conflictBlockLastRowStyle,
};

const activeButtonStyle: CssProps = {
  fontWeight: 600,
};

const isBlockPaddingRow = (row: RowItem | undefined) =>
  row?.kind === "spacer" && row.isBlockPadding;

const FILE_CONTENT_ROW_HEIGHT_SIZE = 21;
const FILE_CONTENT_OVERSCAN_ROWS = 20;

const noWrapFileContainerStyle: CssProps = {
  whiteSpace: "pre",
  overflowWrap: "normal",
};

export interface IFilesTreeTextFileProps {
  filePath: string;
  file: Pick<FilesTreeFile, "rows" | "rowsCount">;
  scrollingRef?: RefObject<HTMLDivElement | null>;
  panelSide?: ConflictPanelSide;
  blockResolutions?: BlockResolutions | null;
  onBlockAction?: (blockIndex: number, choice: BlockResolutionChoice) => void;
  manuallyEditedBlocks?: Record<number, true>;
  noWrap?: boolean;
  maxLineChars?: number;
}

export const FilesTreeTextFile = memo(
  ({
    filePath,
    file,
    scrollingRef,
    panelSide,
    blockResolutions,
    onBlockAction,
    manuallyEditedBlocks,
    noWrap,
    maxLineChars,
  }: IFilesTreeTextFileProps) => {
    // Conflict panes share physical row indices for synchronized scrolling.
    const rows = useMemo(
      () => (noWrap || panelSide ? file.rows : wrapPreviewRows(file.rows)),
      [file.rows, noWrap, panelSide]
    );
    const itemSize =
      rows === file.rows
        ? FILE_CONTENT_ROW_HEIGHT_SIZE
        : blockHeightHint(file.rows.length, rows.length);
    const digits = Math.max(2, file.rowsCount.toString().length + 2);

    useEffect(() => {
      if (scrollingRef?.current) {
        scrollingRef.current.scrollTop = 0;
      }
    }, [filePath, scrollingRef]);

    return (
      <pre
        css={[fileContainerStyle, noWrap && noWrapFileContainerStyle]}
        style={{
          backgroundImage: `linear-gradient(${themeVars.color.background.elevated.medium}, ${themeVars.color.background.elevated.medium}), linear-gradient(${themeVars.color.neutral[200]}, ${themeVars.color.neutral[200]})`,
          backgroundSize: `${digits}ch 100%, 1px 100%`,
          backgroundPosition: `0 0, ${digits}ch`,
          ...(noWrap &&
            maxLineChars && {
              minWidth: `calc(${maxLineChars + digits + 2}ch + ${themeVars.size.dimension[12]})`,
            }),
        }}
      >
        <Virtualizer
          key={itemSize ?? "auto"}
          scrollRef={scrollingRef}
          data={{ length: rows.length }}
          itemSize={itemSize}
          bufferSize={FILE_CONTENT_OVERSCAN_ROWS * FILE_CONTENT_ROW_HEIGHT_SIZE}
        >
          {(_, index) => (
            <VirtualRow
              key={index}
              item={rows[index]}
              prevBlockIdx={
                index > 0 && !isBlockPaddingRow(rows[index - 1])
                  ? rows[index - 1]?.conflictBlockIndex
                  : undefined
              }
              nextBlockIdx={
                !isBlockPaddingRow(rows[index + 1])
                  ? rows[index + 1]?.conflictBlockIndex
                  : undefined
              }
              digits={digits}
              panelSide={panelSide}
              blockResolutions={blockResolutions}
              onBlockAction={onBlockAction}
              manuallyEditedBlocks={manuallyEditedBlocks}
            />
          )}
        </Virtualizer>
      </pre>
    );
  }
);

interface VirtualRowProps {
  item: RowItem;
  prevBlockIdx: number | undefined;
  nextBlockIdx: number | undefined;
  digits: number;
  panelSide?: ConflictPanelSide;
  blockResolutions?: BlockResolutions | null;
  onBlockAction?: (blockIndex: number, choice: BlockResolutionChoice) => void;
  manuallyEditedBlocks?: Record<number, true>;
}

const VirtualRow = memo(
  ({
    item,
    prevBlockIdx,
    nextBlockIdx,
    digits,
    panelSide,
    blockResolutions,
    onBlockAction,
    manuallyEditedBlocks,
  }: VirtualRowProps) => {
    const isSpacer = item.kind === "spacer";
    const isDeleted = item.kind === "deleted";
    const blockIdx = item.conflictBlockIndex;
    const isInConflictBlock = blockIdx !== undefined;
    const isResultPanel = panelSide === "result";
    const isUnresolvedInResult =
      isResultPanel && isInConflictBlock && !blockResolutions?.[blockIdx];

    // The gutter (line-number column) stays gray; only the content is tinted.
    let background = "initial";

    if (isDeleted || isUnresolvedInResult) {
      background = darkerRed;
    } else if (item.kind === "line" && item.isInsert) {
      background = darkerGreen;
    }

    const isFirstRowInBlock = isInConflictBlock && prevBlockIdx !== blockIdx;
    const isLastRowInBlock = isInConflictBlock && nextBlockIdx !== blockIdx;

    const currentChoice =
      isInConflictBlock && blockResolutions
        ? blockResolutions[blockIdx]
        : undefined;

    const isEdgeRow = isFirstRowInBlock || isLastRowInBlock;
    const isBasePanel = panelSide === "base";

    const isManuallyEdited =
      isInConflictBlock && manuallyEditedBlocks?.[blockIdx];

    const showActionHeader =
      isFirstRowInBlock &&
      panelSide &&
      panelSide !== "result" &&
      panelSide !== "base" &&
      onBlockAction &&
      !isManuallyEdited;

    const showManuallyResolvedHeader =
      isFirstRowInBlock &&
      panelSide &&
      panelSide !== "result" &&
      panelSide !== "base" &&
      isManuallyEdited;

    const showResultHeader =
      isFirstRowInBlock && isResultPanel && currentChoice;

    const showBaseHeader = isFirstRowInBlock && !isSpacer && isBasePanel;

    const rowElement = toJsxRuntime(lineToRoot(item.hast), {
      Fragment,
      jsx,
      jsxs,
    });
    const blockBorder = isResultPanel
      ? blockBorderResult
      : isBasePanel
        ? blockBorderBase
        : blockBorderDefault;

    const blockStyles =
      isInConflictBlock && panelSide && !isBlockPaddingRow(item)
        ? [
            blockBorder.row,
            isFirstRowInBlock && blockBorder.first,
            isLastRowInBlock && blockBorder.last,
            isEdgeRow && conflictBlockEdgeRowStyle,
          ]
        : undefined;

    return (
      <div css={blockStyles}>
        {showActionHeader && (
          <ConflictBlockHeader
            blockIndex={blockIdx}
            panelSide={panelSide}
            currentChoice={currentChoice}
            onAction={onBlockAction}
          />
        )}
        {showManuallyResolvedHeader && <ManuallyResolvedHeader />}
        {showResultHeader && <ResultBlockHeader choice={currentChoice} />}
        {showBaseHeader && <BaseBlockHeader />}
        <div
          css={rowStyle}
          style={{
            gridTemplateColumns: `${digits}ch 1fr`,
            background,
            ...(isSpacer && {
              visibility: "hidden" as const,
              minHeight: FILE_CONTENT_ROW_HEIGHT_SIZE,
            }),
          }}
        >
          <div css={indexStyle}>
            {!isSpacer && !isDeleted && (item.lineNumber || null)}
          </div>
          <span>{rowElement}</span>
        </div>
      </div>
    );
  }
);

interface ConflictBlockHeaderProps {
  blockIndex: number;
  panelSide: ConflictPanelSide;
  currentChoice?: BlockResolutionChoice;
  onAction: (blockIndex: number, choice: BlockResolutionChoice) => void;
}

const ConflictBlockHeader = memo(
  ({
    blockIndex,
    panelSide,
    currentChoice,
    onAction,
  }: ConflictBlockHeaderProps) => {
    const { t } = useTranslation();

    const acceptChoice =
      panelSide === "current"
        ? BlockResolutionChoice.ACCEPT_CURRENT
        : BlockResolutionChoice.ACCEPT_INCOMING;

    const otherAcceptChoice =
      panelSide === "current"
        ? BlockResolutionChoice.ACCEPT_INCOMING
        : BlockResolutionChoice.ACCEPT_CURRENT;

    const handleAccept = useCallback(() => {
      if (currentChoice === otherAcceptChoice) {
        onAction(blockIndex, BlockResolutionChoice.ACCEPT_BOTH);
      } else if (currentChoice === BlockResolutionChoice.ACCEPT_BOTH) {
        onAction(blockIndex, otherAcceptChoice);
      } else {
        onAction(blockIndex, acceptChoice);
      }
    }, [onAction, blockIndex, acceptChoice, otherAcceptChoice, currentChoice]);

    const handleIgnore = useCallback(() => {
      onAction(blockIndex, BlockResolutionChoice.IGNORE);
    }, [onAction, blockIndex]);

    const acceptLabel =
      panelSide === "current"
        ? t("conflicts.acceptCurrent")
        : t("conflicts.acceptIncoming");

    const isAcceptActive =
      currentChoice === acceptChoice ||
      currentChoice === BlockResolutionChoice.ACCEPT_BOTH;
    const isIgnoreActive = currentChoice === BlockResolutionChoice.IGNORE;

    return (
      <div css={conflictBlockHeaderStyle}>
        <Button
          variant="ghost"
          size="sm"
          onClick={handleAccept}
          css={isAcceptActive ? activeButtonStyle : undefined}
        >
          {acceptLabel}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={handleIgnore}
          css={isIgnoreActive ? activeButtonStyle : undefined}
        >
          {t("conflicts.ignore")}
        </Button>
      </div>
    );
  }
);

const ResultBlockHeader = memo(
  ({ choice }: { choice: BlockResolutionChoice }) => {
    const { t } = useTranslation();
    return (
      <div css={conflictBlockHeaderStyle}>
        <Text variant="uiSM">{t(resolutionLabelKeys[choice])}</Text>
      </div>
    );
  }
);

const baseBlockHeaderTextStyle: CssProps = {
  minHeight: 16,
};

const ManuallyResolvedHeader = memo(() => {
  const { t } = useTranslation();
  return (
    <div css={conflictBlockHeaderStyle}>
      <Text variant="uiSM">{t("conflicts.resolution.manuallyResolved")}</Text>
    </div>
  );
});

const BaseBlockHeader = memo(() => {
  const { t } = useTranslation();
  return (
    <div css={conflictBlockHeaderStyle}>
      <Text variant="uiSM" css={baseBlockHeaderTextStyle}>
        {t("base")}
      </Text>
    </div>
  );
});
