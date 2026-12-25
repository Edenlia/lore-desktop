// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  ArrowUpLeftArrowDownRightCollideIcon,
  Button,
  CheckIcon,
  Checkbox,
  ChevronDownIcon,
  ChevronRightIcon,
  CloudArrowDownIcon,
  CloudIcon,
  Counter,
  CubeIcon,
  DotSquareIcon,
  FileIcon,
  FolderIcon,
  FolderOpenIcon,
  LinkIcon,
  LockIcon,
  MinusSquareIcon,
  PlusSquareIcon,
  Tag,
  Text,
  themeVars,
  Tooltip,
} from "@epicgames/eds-react";
import { LoreFileAction } from "@lore-vcs/sdk/types/enums";
import { spacing } from "@renderer/theme/spacing";
import { ellipsisStyle } from "@renderer/theme/styles";
import { splitOutOfViewNodes } from "@renderer/utils/splitOutOfViewNodes";
import { STABLE_EMPTY_OBJECT } from "@renderer/utils/stableReferences";
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { Virtualizer } from "virtua";

import { flattenFilesTree, folderOpenStateKey } from "./flattenFilesTree";
import {
  closestNavigableIndex,
  firstChildRowIndex,
  firstNavigableIndex,
  firstNewChildIndex,
  isNavigableRow,
  lastNavigableIndex,
  nextNavigableIndex,
  parentRowIndex,
  previousNavigableIndex,
} from "./treeNavigation";
import { useOffsetInScrollElement } from "./useOffsetInScrollElement";
import {
  contextMenuAttributeName,
  contextMenuIsNestedRepositoryAttributeName,
  contextMenuNodeTypeAttributeName,
} from "../connected/FilesTreeContextMenuConnected";
import { OverridableSlot } from "../plugins/OverridableSlot";

import type { FilesTreePagination, FilesTreeRow } from "./flattenFilesTree";
import type { CssProps } from "@renderer/theme/styles";
import type { FsNode, FsNodeType } from "@shared/fs";
import type { CSSProperties, FocusEvent, KeyboardEvent } from "react";
import type { VirtualizerHandle } from "virtua";

const fileTreeWrapperStyle: CssProps = {
  display: "flex",
  flexDirection: "column",
  userSelect: "none",
  flexGrow: 0,
  flexShrink: 0,
  width: "100%",
  paddingLeft: spacing(6),
};

const fileTreeIconWrapperStyle: CssProps = {
  width: "32px",
  textAlign: "right",
  display: "inline-block",
  flexShrink: 0,
};

const fileTreeFolderIconStyle: CssProps = {
  color: themeVars.color.foreground.accent,
};

const fileTreeCounterStyle: CssProps = {
  marginLeft: spacing(),
  display: "inline-block",
};

const statusColors: Record<LoreFileAction, string> = {
  [LoreFileAction.ADD]: themeVars.color.foreground.success,
  [LoreFileAction.COPY]: themeVars.color.foreground.success,
  [LoreFileAction.DELETE]: themeVars.color.foreground.critical,
  [LoreFileAction.KEEP]: themeVars.color.foreground.onWarning.secondary,
  [LoreFileAction.MOVE]: themeVars.color.foreground.success,
};

const statusIcons: Record<LoreFileAction, React.ReactElement> = {
  [LoreFileAction.ADD]: <PlusSquareIcon size={16} />,
  [LoreFileAction.COPY]: <PlusSquareIcon size={16} />,
  [LoreFileAction.DELETE]: <MinusSquareIcon size={16} />,
  [LoreFileAction.KEEP]: <DotSquareIcon size={16} />,
  [LoreFileAction.MOVE]: <PlusSquareIcon size={16} />,
};

const iconDirClosed = (
  <>
    <ChevronRightIcon size={16} />
    <FolderIcon size={16} css={fileTreeFolderIconStyle} />
  </>
);

const iconDirOpenDefault = (
  <>
    <ChevronDownIcon size={16} />
    <FolderOpenIcon size={16} css={fileTreeFolderIconStyle} />
  </>
);

const iconDirOpenSelected = (
  <>
    <ChevronDownIcon size={16} />
    <FolderOpenIcon size={16} />
  </>
);

const iconFile = <FileIcon size={16} />;
const iconSymlink = <LinkIcon size={16} />;

const icons: Record<FsNodeType, React.ReactElement> = {
  directory: iconDirClosed,
  file: iconFile,
  symlink: iconSymlink,
  other: iconFile,
};

const getNodeIcon = (
  type: FsNodeType,
  symlinkTargetType: FsNode["symlinkTargetType"],
  isExpandable: boolean,
  isFetched: boolean | undefined,
  isOpen: boolean,
  isSelected: boolean
): React.ReactElement => {
  if (type === "symlink" && symlinkTargetType === "file") return iconFile;

  if (isExpandable && isFetched && isOpen) {
    return isSelected ? iconDirOpenSelected : iconDirOpenDefault;
  }

  if (isExpandable) return iconDirClosed;

  return icons[type];
};

const fileTreeItemStyle: CssProps = {
  display: "flex",
  alignItems: "center",
  gap: spacing(),
  cursor: "pointer",
  padding: spacing(0.5, 1),
  borderRadius: themeVars.size.borderRadius[5],
};

const fileTreeItemTextStyle: CssProps = {
  margin: 0,
  padding: 0,
  lineHeight: 1.2,
};

const fileTreeItemTextSelectedStyle: CssProps = {
  color: themeVars.color.foreground.inverse,
};

const fileTreeEmptyItemWrapperStyle: CssProps = {
  paddingLeft: spacing(2),
};

const fileTreeEmptyItemStyle: CssProps = {
  display: "flex",
  width: "100%",
  alignItems: "center",
  padding: spacing(1, 2),
};

const fileTreeActionsStyle: CssProps = {
  marginLeft: "auto",
  display: "flex",
  alignItems: "center",
  gap: spacing(),
  flexShrink: 0,
};

const fileTreeStatusIconStyle: CssProps = {
  flexShrink: 0,
  display: "flex",
  alignItems: "center",
  gap: spacing(),
};

const fileTreeSymlinkBadgeStyle: CssProps = {
  display: "flex",
  alignItems: "center",
};

const fileTreeNestedRepositoryBadgeStyle: CssProps = {
  display: "flex",
  alignItems: "center",
  flexShrink: 0,
};

const fileTreeConflictIconStyle: CssProps = {
  color: themeVars.color.foreground.warning,
};

const fileTreeConflictResolvedIconStyle: CssProps = {
  color: themeVars.color.foreground.success,
};

const fileTreeItemSelectedStyle: CssProps = {
  background: themeVars.color.foreground.accent,
  color: themeVars.color.foreground.inverse,
};

const fileTreeItemHoverStyle: CssProps = {
  "&:hover": {
    background: themeVars.color.background.fill.subtle.hover,
  },
};

// Dims ignored, unselected rows (text + icons) via the EDS disabled-opacity
// token. Selected style overrides it via array-composition order.
const fileTreeItemIgnoredStyle: CssProps = {
  opacity: themeVars.opacity.disabled,
};

const fileTreeAddToViewButtonStyle: CssProps = {
  flexShrink: 0,
};

const fileTreeOutOfViewBadgeStyle: CssProps = {
  display: "flex",
  alignItems: "center",
  flexShrink: 0,
  color: themeVars.color.foreground.secondary,
};

const fileTreeOutOfViewBadgeButtonStyle: CssProps = {
  ...fileTreeOutOfViewBadgeStyle,
  padding: 0,
  border: "none",
  background: "none",
  font: "inherit",
  cursor: "pointer",
  ":disabled": { cursor: "default" },
  // Chromium bubbles clicks on a disabled button's child to the row; make the button the target.
  svg: { pointerEvents: "none" },
};

// Plain cloud: undownloaded on a virtual clone; can sit next to the
// out-of-view badge. Inherits row color so it inverts when selected.
const fileTreeUndownloadedBadgeStyle: CssProps = {
  display: "flex",
  alignItems: "center",
  flexShrink: 0,
};

const fileTreeHiddenChildrenStyle: CssProps = {
  color: themeVars.color.foreground.secondary,
};

const noPaddingStyle: CSSProperties = { paddingLeft: 0 };
const inheritedColorStyle: CSSProperties = { color: "inherit" };

const loadingStyle: CSSProperties = {
  paddingLeft: 0,
  opacity: 0.5,
  pointerEvents: "none",
};

// Rendered outside the dimmed wrapper so the label itself stays legible.
const loadingLabelStyle: CssProps = {
  padding: spacing(1, 2),
};

const noOpCallback = (e: React.MouseEvent) => {
  e.preventDefault();
  e.stopPropagation();
};

const rowWrapperStyle: CssProps = {
  display: "flex",
  flexDirection: "column",
  userSelect: "none",
  width: "100%",
};

const indentStyle = (level: number): CSSProperties => ({
  paddingLeft: spacing(6 * level),
});

// Placeholder text sits 8px past its folder row.
const placeholderIndentStyle = (level: number): CSSProperties => ({
  paddingLeft: spacing(6 * level + 2),
});

const isSymlinkToDirectory = (node: FsNode) =>
  node.type === "symlink" && node.symlinkTargetType === "directory";

const rowKeyAttribute = "data-tree-row-key";

// Plugin row actions may hold controls that use arrow keys themselves.
const isEditableElement = (element: HTMLElement) =>
  element.isContentEditable ||
  element.matches(
    'textarea, select, input:not([type="checkbox"]), [role="slider"], [role="textbox"]'
  );

const findRowElement = (root: HTMLElement | null, key: string) => {
  if (!root) return undefined;
  for (const element of root.querySelectorAll<HTMLElement>(
    `[${rowKeyAttribute}]`
  )) {
    if (element.getAttribute(rowKeyAttribute) === key) return element;
  }
  return undefined;
};

// A virtualised row may not be mounted until the scroll it triggers renders.
const maxFocusRetryFrames = 5;

export interface ChangeTreeActions {
  flat: boolean;
  locked: ReadonlySet<string>;
  onPick: (
    node: FsNode,
    event: React.MouseEvent | React.KeyboardEvent,
    rows: readonly FilesTreeRow[]
  ) => void;
  onMove: (node: FsNode) => void;
  onPointerDown: (
    node: FsNode,
    event: React.PointerEvent<HTMLDivElement>
  ) => void;
}

type FilesTreeNodeProps = {
  changeActions?: ChangeTreeActions;
  onPick?: (node: FsNode, event: React.MouseEvent) => void;
  node: FsNode;
  rowKey: string;
  // The tree's single Tab stop (roving tabindex).
  isFocusable: boolean;
  level: number;
  isExpandable: boolean;
  isOpen: boolean;
  selectedFilePath?: string | null;
  multiSelectedFilePaths?: ReadonlySet<string>;
  selectable?: boolean;
  selectionDisabled?: boolean;
  onToggleFolder: (node: FsNode, willOpen: boolean) => void;
  onFileClick: (node: FsNode) => void;
  onSelectedClick?: (node: FsNode, selected: boolean) => void;
  onFileMultiSelect?: (node: FsNode, event: React.MouseEvent) => void;
  onFileDoubleClick?: (node: FsNode) => void;
  // Out-of-view file card's "Add to view" action. Folders aren't offered
  // this — widening a whole folder goes through the switch dialog.
  onAddToView?: (node: FsNode) => void;
  // True while any Add-to-view request is in flight; only one can run at a
  // time (FilesTreeConnected), so every row's button disables together.
  isAddingToView?: boolean;
  // See FilesTreeProps.
  isVirtualizedRepository?: boolean;
};

const FilesTreeNode = memo(
  ({
    node,
    rowKey,
    changeActions,
    onPick,
    isFocusable,
    level,
    isExpandable,
    isOpen,
    selectedFilePath = null,
    multiSelectedFilePaths,
    selectable = false,
    selectionDisabled = false,
    onToggleFolder,
    onFileClick,
    onSelectedClick,
    onFileMultiSelect,
    onFileDoubleClick,
    onAddToView,
    isAddingToView = false,
    isVirtualizedRepository = false,
  }: FilesTreeNodeProps) => {
    const { t } = useTranslation();
    const nameId = useId();
    const isFetched = node.isFetched;

    const isSelected = selectedFilePath === `/${node.relativePath}`;
    const isMultiSelected =
      multiSelectedFilePaths?.has(`/${node.relativePath}`) ?? false;

    const symlinkTooltip = useMemo(
      () =>
        node.type === "symlink" && node.symlinkTarget
          ? `${t("filesTree.symlink.tooltip")} → ${node.symlinkTarget}`
          : undefined,
      [node.type, node.symlinkTarget, t]
    );

    const icon = useMemo(
      () =>
        getNodeIcon(
          node.type,
          node.symlinkTargetType,
          isExpandable,
          isFetched,
          isOpen,
          isSelected || isMultiSelected
        ),
      [
        node.type,
        node.symlinkTargetType,
        isExpandable,
        isFetched,
        isOpen,
        isSelected,
        isMultiSelected,
      ]
    );

    const indent = useMemo(() => indentStyle(level), [level]);

    const hasConflict = !isExpandable && node.status?.flagConflict;
    const statusAction = !hasConflict ? node.status?.action : null;
    const statusColor =
      statusAction != null ? statusColors[statusAction] : undefined;

    const handleClick = (event: React.MouseEvent) => {
      if (onPick) {
        onPick(node, event);
        if (
          !event.ctrlKey &&
          !event.metaKey &&
          !event.shiftKey &&
          event.detail < 2 &&
          node.type !== "directory" &&
          !isSelected
        )
          onFileClick(node);
      } else if (isExpandable) {
        onToggleFolder(node, !isOpen);
      } else if (
        onFileMultiSelect &&
        (event.ctrlKey || event.metaKey || event.shiftKey)
      ) {
        onFileMultiSelect(node, event);
      } else {
        onFileClick(node);
      }
    };

    // A nested repository is a directory, so it is not a file to open.
    const handleDoubleClick = changeActions
      ? () => changeActions.onMove(node)
      : onFileDoubleClick && !isExpandable && !node.isNestedRepository
        ? () => onFileDoubleClick(node)
        : undefined;

    // Folders go through the switch dialog, not here; ignored paths
    // (.loreignore) are separate and adding one wouldn't reveal it anyway.
    // isNestedRepository is excluded separately: it's also !isExpandable
    // (never has children to expand into), but it's a directory, not a file.
    const isAddableToView =
      !isExpandable &&
      !node.isNestedRepository &&
      !node.isIgnored &&
      node.isOutOfView &&
      !!onAddToView;

    // A local status (added/modified/conflicted) means the content is
    // already on disk, so it isn't "undownloaded" even on a virtual clone.
    const isUndownloaded =
      isVirtualizedRepository &&
      !isExpandable &&
      !node.isNestedRepository &&
      !hasConflict &&
      statusAction == null;

    const handleAddToView = (event: React.MouseEvent) => {
      noOpCallback(event);
      onAddToView?.(node);
    };

    const contextMenuProps = node.isInsideSymlink
      ? undefined
      : {
          [contextMenuAttributeName]: node.fullPath,
          [contextMenuNodeTypeAttributeName]: node.type,
          [contextMenuIsNestedRepositoryAttributeName]: node.isNestedRepository
            ? "true"
            : "false",
        };

    return (
      <div css={rowWrapperStyle} style={indent} {...contextMenuProps}>
        <div
          css={[
            fileTreeItemStyle,
            (isSelected || isMultiSelected) && fileTreeItemSelectedStyle,
            fileTreeItemHoverStyle,
            // Dimmed the same way an ignored row is; the cloud badge below
            // is what tells the two apart.
            (node.isIgnored || node.isOutOfView) &&
              !isSelected &&
              !isMultiSelected &&
              fileTreeItemIgnoredStyle,
          ]}
          role="treeitem"
          onPointerDown={
            changeActions && !selectionDisabled
              ? (event) => changeActions.onPointerDown(node, event)
              : undefined
          }
          title={changeActions ? node.relativePath : undefined}
          aria-labelledby={nameId}
          aria-level={level + 1}
          aria-expanded={isExpandable ? isOpen : undefined}
          aria-selected={isSelected || isMultiSelected}
          tabIndex={isFocusable ? 0 : -1}
          {...{ [rowKeyAttribute]: rowKey }}
          onClick={handleClick}
          onDoubleClick={handleDoubleClick}
        >
          {selectable ? (
            <Checkbox
              aria-label={`Select ${node.name}`}
              onClick={noOpCallback}
              onChange={(checked) => onSelectedClick?.(node, checked)}
              checked={node.isStaged}
              disabled={
                selectionDisabled ||
                (node.status?.flagConflict && !node.isConflictUnresolved)
              }
            />
          ) : null}
          <span
            css={fileTreeIconWrapperStyle}
            onPointerDown={
              changeActions && isExpandable
                ? (event) => event.stopPropagation()
                : undefined
            }
            style={isSelected ? inheritedColorStyle : undefined}
            onClick={
              changeActions && isExpandable
                ? (event) => {
                    event.stopPropagation();
                    onToggleFolder(node, !isOpen);
                  }
                : undefined
            }
            onDoubleClick={
              changeActions && isExpandable ? noOpCallback : undefined
            }
          >
            {changeActions?.flat && node.type === "directory" ? (
              <FolderIcon size={16} />
            ) : (
              icon
            )}
          </span>
          <Text
            id={nameId}
            css={[
              fileTreeItemTextStyle,
              (isSelected || isMultiSelected) && fileTreeItemTextSelectedStyle,
              ellipsisStyle,
            ]}
            variant="paragraphMD"
          >
            {changeActions?.flat ? node.relativePath : node.name}
          </Text>
          {changeActions?.locked.has(node.relativePath) && node.status && (
            <span
              title={t("submit.locks.hint")}
              aria-label={t("submit.locks.locked")}
              css={{ display: "flex", flexShrink: 0 }}
            >
              <LockIcon size={14} />
            </span>
          )}
          {node.hasStatusChanges && node.type === "directory" ? (
            <Counter
              css={fileTreeCounterStyle}
              dot
              dotLabel={t("filesTree.files.contains-changes")}
              value={0}
            />
          ) : null}
          <div css={fileTreeActionsStyle}>
            <OverridableSlot
              tag="file-row.actions"
              filePath={node.relativePath}
              nodeType={node.type}
            >
              {node.type === "symlink" ||
              node.isNestedRepository ||
              hasConflict ||
              statusAction != null ? (
                <div css={fileTreeStatusIconStyle}>
                  {node.type === "symlink" ? (
                    <span
                      title={symlinkTooltip}
                      css={fileTreeSymlinkBadgeStyle}
                    >
                      <LinkIcon size={16} />
                    </span>
                  ) : null}
                  {node.isNestedRepository ? (
                    <Tooltip label={t("filesTree.nestedRepository.tooltip")}>
                      <span css={fileTreeNestedRepositoryBadgeStyle}>
                        {/* as="span": AttributeContextMenu's right-click
                        row marker repaints every descendant div grey while
                        open — a div here would lose this badge's color. */}
                        <Tag
                          as="span"
                          size="sm"
                          color="neutral"
                          emphasis="high"
                          icon={<CubeIcon size={12} />}
                          label={t("filesTree.nestedRepository.badge")}
                        />
                      </span>
                    </Tooltip>
                  ) : null}
                  {hasConflict ? (
                    !node.isConflictUnresolved ? (
                      <CheckIcon
                        size={16}
                        css={
                          !isSelected
                            ? fileTreeConflictResolvedIconStyle
                            : STABLE_EMPTY_OBJECT
                        }
                        style={
                          isSelected ? inheritedColorStyle : STABLE_EMPTY_OBJECT
                        }
                      />
                    ) : (
                      <ArrowUpLeftArrowDownRightCollideIcon
                        size={16}
                        css={
                          !isSelected
                            ? fileTreeConflictIconStyle
                            : STABLE_EMPTY_OBJECT
                        }
                        style={
                          isSelected ? inheritedColorStyle : STABLE_EMPTY_OBJECT
                        }
                      />
                    )
                  ) : statusAction != null ? (
                    <span
                      style={{ color: isSelected ? "inherit" : statusColor }}
                    >
                      {statusIcons[statusAction]}
                    </span>
                  ) : null}
                </div>
              ) : null}
            </OverridableSlot>
            {isAddableToView ? (
              <Button
                css={fileTreeAddToViewButtonStyle}
                size="sm"
                variant="ghost"
                disabled={isAddingToView}
                aria-label={t("filesTree.outOfView.addToViewAriaLabel", {
                  name: node.name,
                })}
                onClick={handleAddToView}
              >
                {t("filesTree.outOfView.addToView")}
              </Button>
            ) : null}
            {node.isDirectlyOutOfView ? (
              isAddableToView ? (
                <Tooltip label={t("filesTree.outOfView.notInViewAddTooltip")}>
                  <button
                    type="button"
                    css={fileTreeOutOfViewBadgeButtonStyle}
                    data-testid="out-of-view-badge"
                    disabled={isAddingToView}
                    aria-label={t("filesTree.outOfView.addToViewAriaLabel", {
                      name: node.name,
                    })}
                    onClick={handleAddToView}
                  >
                    <CloudArrowDownIcon size={16} />
                  </button>
                </Tooltip>
              ) : (
                <Tooltip label={t("filesTree.outOfView.notInViewTooltip")}>
                  <span
                    css={fileTreeOutOfViewBadgeStyle}
                    data-testid="out-of-view-badge"
                  >
                    <CloudArrowDownIcon size={16} />
                  </span>
                </Tooltip>
              )
            ) : null}
            {isUndownloaded ? (
              <Tooltip label={t("filesTree.files.notDownloaded")}>
                <span
                  css={fileTreeUndownloadedBadgeStyle}
                  data-testid="undownloaded-badge"
                  aria-label={t("filesTree.files.notDownloaded")}
                >
                  <CloudIcon size={16} />
                </span>
              </Tooltip>
            ) : null}
          </div>
        </div>
      </div>
    );
  },
  (prev, next) => {
    // Producers depend on primitives, so these identities are stable; comparing
    // them stops a row keeping a stale closure after a branch switch.
    if (
      prev.changeActions !== next.changeActions ||
      prev.onPick !== next.onPick
    )
      return false;
    if (prev.onToggleFolder !== next.onToggleFolder) return false;
    if (prev.onFileClick !== next.onFileClick) return false;
    if (prev.onSelectedClick !== next.onSelectedClick) return false;
    if (prev.onFileMultiSelect !== next.onFileMultiSelect) return false;
    if (prev.onFileDoubleClick !== next.onFileDoubleClick) return false;
    if (prev.onAddToView !== next.onAddToView) return false;
    if (prev.rowKey !== next.rowKey) return false;
    if (prev.isFocusable !== next.isFocusable) return false;
    if (prev.selectionDisabled !== next.selectionDisabled) return false;
    if (prev.selectable !== next.selectable) return false;
    if (prev.level !== next.level) return false;
    if (prev.isExpandable !== next.isExpandable) return false;
    if (prev.isOpen !== next.isOpen) return false;
    if (prev.node.fullPath !== next.node.fullPath) return false;
    if (prev.node.type !== next.node.type) return false;
    if (prev.node.isFetched !== next.node.isFetched) return false;
    if (prev.node.status?.action !== next.node.status?.action) return false;
    if (prev.node.status?.flagConflict !== next.node.status?.flagConflict)
      return false;
    if (prev.node.isConflictUnresolved !== next.node.isConflictUnresolved)
      return false;
    if (prev.node.hasStatusChanges !== next.node.hasStatusChanges) return false;
    if (prev.node.isStaged !== next.node.isStaged) return false;
    if (prev.node.isIgnored !== next.node.isIgnored) return false;
    if (prev.node.isOutOfView !== next.node.isOutOfView) return false;
    if (prev.node.isDirectlyOutOfView !== next.node.isDirectlyOutOfView)
      return false;
    if (prev.node.symlinkTargetType !== next.node.symlinkTargetType)
      return false;
    if (prev.node.symlinkTarget !== next.node.symlinkTarget) return false;
    if (prev.node.isNestedRepository !== next.node.isNestedRepository)
      return false;
    if (prev.node.isInsideSymlink !== next.node.isInsideSymlink) return false;

    const nodePath = `/${next.node.relativePath}`;
    if (
      (prev.selectedFilePath === nodePath) !==
      (next.selectedFilePath === nodePath)
    ) {
      return false;
    }
    const wasMultiSelected =
      prev.multiSelectedFilePaths?.has(nodePath) ?? false;
    const isMultiSelected = next.multiSelectedFilePaths?.has(nodePath) ?? false;
    if (wasMultiSelected !== isMultiSelected) return false;

    if ((prev.isAddingToView ?? false) !== (next.isAddingToView ?? false))
      return false;
    if (
      (prev.isVirtualizedRepository ?? false) !==
      (next.isVirtualizedRepository ?? false)
    )
      return false;

    return true;
  }
);

const FilesTreePlaceholderRow = memo(
  ({
    level,
    text,
    dimmed,
  }: {
    level: number;
    text: string;
    dimmed: boolean;
  }) => (
    <div
      css={fileTreeEmptyItemWrapperStyle}
      style={placeholderIndentStyle(level)}
    >
      <div css={fileTreeEmptyItemStyle}>
        <span css={fileTreeIconWrapperStyle} />
        <Text
          css={[fileTreeItemTextStyle, dimmed && fileTreeHiddenChildrenStyle]}
          variant="paragraphMD"
        >
          {text}
        </Text>
      </div>
    </div>
  )
);

const FilesTreeShowMoreRow = memo(
  ({
    rowKey,
    isFocusable,
    level,
    relativePath,
    remaining,
    isLoading,
    onShowMore,
  }: {
    rowKey: string;
    isFocusable: boolean;
    level: number;
    relativePath: string;
    remaining: number;
    isLoading: boolean;
    onShowMore?: (relativePath: string) => void;
  }) => {
    const { t } = useTranslation();
    const handleClick = useCallback(
      () => onShowMore?.(relativePath),
      [onShowMore, relativePath]
    );
    return (
      <div css={fileTreeEmptyItemWrapperStyle} style={indentStyle(level)}>
        <div
          css={fileTreeEmptyItemStyle}
          role="treeitem"
          aria-level={level + 1}
          aria-disabled={isLoading || !onShowMore}
          tabIndex={isFocusable ? 0 : -1}
          {...{ [rowKeyAttribute]: rowKey }}
        >
          <span css={fileTreeIconWrapperStyle} />
          {/* Out of the Tab order: the row is the tree's keyboard target. */}
          <Button
            size="sm"
            variant="ghost"
            tabIndex={-1}
            disabled={isLoading || !onShowMore}
            onClick={handleClick}
          >
            {t("filesTree.showMore", { count: remaining })}
          </Button>
        </div>
      </div>
    );
  }
);

export interface FilesTreeProps {
  changeActions?: ChangeTreeActions;
  tree: FsNode[];
  // Directories whose listing was cut to a page; each gets a "Show more" row.
  pagination?: FilesTreePagination;
  onShowMore?: (relativePath: string) => void;
  selectedFilePath?: string | null;
  multiSelectedFilePaths?: ReadonlySet<string>;
  selectable?: boolean;
  // Locks only the staging checkboxes; rows stay clickable for preview.
  selectionDisabled?: boolean;
  expandedByDefault?: boolean;
  isLoading?: boolean;
  // Shown above the dimmed tree while isLoading.
  loadingLabel?: string;
  // Out-of-view rows are hidden by default (ref 25652); this shows them
  // dimmed instead, same as an ignored row.
  showOutOfView?: boolean;
  // Scroll element rows are virtualised against. null (ref not attached yet)
  // renders nothing so a large tree never mounts in full; omit to render all.
  scrollElement?: HTMLElement | null;
  onFileClick: (node: FsNode) => void;
  onDirectoryClick?: (node: FsNode, willOpen: boolean) => void;
  onSelectedClick?: (node: FsNode, selected: boolean) => void;
  onFileMultiSelect?: (node: FsNode, event: React.MouseEvent) => void;
  onFileDoubleClick?: (node: FsNode) => void;
  // Out-of-view file card's "Add to view" action.
  onAddToView?: (node: FsNode) => void;
  // True while any Add-to-view request is in flight (only one runs at a time).
  isAddingToView?: boolean;
  // Every file is undownloaded until Lore reports what the store holds
  // (VFS interactive design §3) — Desktop can't tell otherwise, so every
  // file on a virtual clone gets a cloud badge.
  isVirtualizedRepository?: boolean;
}

export const FilesTree = ({
  tree,
  changeActions,
  pagination,
  onShowMore,
  selectedFilePath,
  multiSelectedFilePaths,
  selectable = false,
  selectionDisabled = false,
  expandedByDefault = false,
  isLoading = false,
  loadingLabel,
  showOutOfView = false,
  scrollElement,
  onFileClick,
  onDirectoryClick,
  onSelectedClick,
  onFileMultiSelect,
  onFileDoubleClick,
  onAddToView,
  isAddingToView = false,
  isVirtualizedRepository = false,
}: FilesTreeProps) => {
  const { t } = useTranslation();
  const rootRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLElement | null>(null);
  scrollRef.current = scrollElement ?? null;
  const startMargin = useOffsetInScrollElement(rootRef, scrollElement);
  // Read only when a folder is first flattened, so a selection change doesn't
  // re-flatten every row.
  const selectedFilePathRef = useRef(selectedFilePath);
  selectedFilePathRef.current = selectedFilePath;

  // Only folders the user has toggled, keyed by fullPath so a toggle in one
  // repository doesn't apply to a same-named folder in the next.
  const [openOverrides, setOpenOverrides] = useState<Record<string, boolean>>(
    () => Object.create(null)
  );

  const isOpen = useCallback(
    (node: FsNode) => {
      const override = openOverrides[node.fullPath];
      if (override !== undefined) return override;
      return (
        !!selectedFilePathRef.current?.startsWith(folderOpenStateKey(node)) ||
        (!!node.children && expandedByDefault)
      );
    },
    [openOverrides, expandedByDefault]
  );

  const onToggleFolder = useCallback(
    (node: FsNode, willOpen: boolean) => {
      setOpenOverrides((prev) => {
        const next: Record<string, boolean> = Object.assign(
          Object.create(null),
          prev
        );
        next[node.fullPath] = willOpen;
        return next;
      });
      if (willOpen && !node.isFetched) {
        onDirectoryClick?.(node, true);
      } else if (!willOpen && !isSymlinkToDirectory(node)) {
        onDirectoryClick?.(node, false);
      }
    },
    [onDirectoryClick]
  );

  const rows = useMemo(
    () =>
      flattenFilesTree(tree, {
        showOutOfView,
        isOpen,
        pagination,
        flat: changeActions?.flat,
      }),
    [tree, showOutOfView, isOpen, pagination, changeActions?.flat]
  );
  const pickRow = useCallback(
    (node: FsNode, event: React.MouseEvent) => {
      changeActions?.onPick(node, event, rows);
    },
    [changeActions, rows]
  );

  const [focusedRowKey, setFocusedRowKey] = useState<string | null>(null);
  const virtualizerRef = useRef<VirtualizerHandle>(null);
  // A "Show more" row activated from the keyboard; once the page loads, focus
  // moves to the first row the page added.
  const pendingShowMoreRef = useRef<{
    key: string;
    directory: string;
    previousKeys: Record<string, true>;
    index: number;
    remaining: number;
    sawLoading: boolean;
  } | null>(null);
  const treeHasFocusRef = useRef(false);
  const lastFocusedIndexRef = useRef(0);

  const tabStopIndex = useMemo(() => {
    if (isLoading) return -1;
    const focused =
      focusedRowKey === null
        ? -1
        : rows.findIndex((row) => row.key === focusedRowKey);
    if (focused >= 0) return focused;
    const selected = rows.findIndex(
      (row) =>
        row.kind === "node" && `/${row.node.relativePath}` === selectedFilePath
    );
    return selected >= 0 ? selected : firstNavigableIndex(rows);
  }, [isLoading, rows, focusedRowKey, selectedFilePath]);

  // Bumped per request so a pending retry chain for an older target, or for an
  // unmounted tree, gives up.
  const focusRequestRef = useRef(0);
  useEffect(
    () => () => {
      focusRequestRef.current += 1;
    },
    []
  );

  const focusRow = useCallback(
    (index: number) => {
      const row = rows[index];
      if (!row) return;
      const request = ++focusRequestRef.current;
      const tryFocus = (framesLeft: number) => {
        if (focusRequestRef.current !== request) return;
        const element = findRowElement(rootRef.current, row.key);
        if (element) {
          element.focus();
        } else if (framesLeft > 0) {
          requestAnimationFrame(() => tryFocus(framesLeft - 1));
        }
      };
      if (!findRowElement(rootRef.current, row.key)) {
        virtualizerRef.current?.scrollToIndex(index, { align: "nearest" });
      }
      tryFocus(maxFocusRetryFrames);
    },
    [rows]
  );

  const keepMounted = useMemo(
    () => (tabStopIndex >= 0 ? [tabStopIndex] : undefined),
    [tabStopIndex]
  );

  // Cleared before every recovery; a row that takes focus sets it again, so a
  // recovery that can't land never pulls focus back in later.
  const recoverFocus = useCallback(
    (index: number) => {
      treeHasFocusRef.current = false;
      focusRow(index);
    },
    [focusRow]
  );

  useEffect(() => {
    const focused =
      focusedRowKey === null
        ? -1
        : rows.findIndex((row) => row.key === focusedRowKey);
    if (focused >= 0) lastFocusedIndexRef.current = focused;

    const pending = pendingShowMoreRef.current;
    if (pending) {
      const more = rows.find((row) => row.key === pending.key);
      if (more?.kind === "more") {
        if (more.isLoading) pending.sawLoading = true;
        const settled =
          more.remaining !== pending.remaining ||
          (pending.sawLoading && !more.isLoading);
        if (!settled) return;
      }
      pendingShowMoreRef.current = null;
      const firstNew = firstNewChildIndex(
        rows,
        pending.directory,
        pending.previousKeys
      );
      const moreIndex = more ? rows.indexOf(more) : -1;
      recoverFocus(
        firstNew >= 0
          ? firstNew
          : moreIndex >= 0
            ? moreIndex
            : closestNavigableIndex(rows, pending.index)
      );
      return;
    }

    if (focusedRowKey === null || focused >= 0) return;
    // The focused row left the list (collapsed from outside, deleted, hidden);
    // keep focus in the tree instead of dropping it to <body>.
    const active = document.activeElement;
    if (treeHasFocusRef.current && (!active || active === document.body)) {
      recoverFocus(closestNavigableIndex(rows, lastFocusedIndexRef.current));
    }
  }, [rows, focusedRowKey, recoverFocus]);

  const handleTreeFocus = useCallback((event: FocusEvent<HTMLElement>) => {
    const key = event.target
      .closest(`[${rowKeyAttribute}]`)
      ?.getAttribute(rowKeyAttribute);
    if (key == null) return;
    treeHasFocusRef.current = true;
    if (pendingShowMoreRef.current?.key !== key) {
      pendingShowMoreRef.current = null;
    }
    setFocusedRowKey(key);
  }, []);

  // A focused row that unmounts also blurs; only a blur from a row that is
  // still mounted means the user moved focus out of the tree.
  const handleTreeBlur = useCallback((event: FocusEvent<HTMLElement>) => {
    const blurred = event.target;
    queueMicrotask(() => {
      if (
        blurred.isConnected &&
        !rootRef.current?.contains(document.activeElement)
      ) {
        treeHasFocusRef.current = false;
        pendingShowMoreRef.current = null;
      }
    });
  }, []);

  const handleTreeKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (isLoading || event.altKey || event.ctrlKey || event.metaKey) return;
    const target = event.target as HTMLElement;
    const item = target.closest<HTMLElement>(`[${rowKeyAttribute}]`);
    if (!item || (target !== item && isEditableElement(target))) return;
    const index = rows.findIndex(
      (row) => row.key === item.getAttribute(rowKeyAttribute)
    );
    const row = rows[index];
    if (!row) return;

    let targetIndex = -1;
    switch (event.key) {
      case "ArrowDown":
        targetIndex = nextNavigableIndex(rows, index);
        break;
      case "ArrowUp":
        targetIndex = previousNavigableIndex(rows, index);
        break;
      case "Home":
        targetIndex = firstNavigableIndex(rows);
        break;
      case "End":
        targetIndex = lastNavigableIndex(rows);
        break;
      case "ArrowRight":
        if (row.kind !== "node" || !row.isExpandable) break;
        if (!row.isOpen) onToggleFolder(row.node, true);
        else targetIndex = firstChildRowIndex(rows, index);
        break;
      case "ArrowLeft":
        if (row.kind === "node" && row.isExpandable && row.isOpen) {
          onToggleFolder(row.node, false);
        } else {
          targetIndex = parentRowIndex(rows, index);
        }
        break;
      case "Enter":
      case " ":
        // A focused checkbox or button inside the row handles its own keys.
        if (target !== item) return;
        if (row.kind === "node") {
          if (changeActions) {
            changeActions.onPick(row.node, event, rows);
            if (row.node.type !== "directory" && event.key === "Enter")
              onFileClick(row.node);
          } else if (row.isExpandable) onToggleFolder(row.node, !row.isOpen);
          else onFileClick(row.node);
        } else if (row.kind === "more" && !row.isLoading && onShowMore) {
          const previousKeys: Record<string, true> = Object.create(null);
          for (const shown of rows) previousKeys[shown.key] = true;
          pendingShowMoreRef.current = {
            key: row.key,
            directory: row.relativePath,
            previousKeys,
            index,
            remaining: row.remaining,
            sawLoading: false,
          };
          onShowMore(row.relativePath);
        }
        break;
      default:
        return;
    }
    event.preventDefault();
    if (targetIndex >= 0 && isNavigableRow(rows[targetIndex])) {
      const targetRow = rows[targetIndex];
      if (event.shiftKey && targetRow.kind === "node")
        changeActions?.onPick(targetRow.node, event, rows);
      focusRow(targetIndex);
    }
  };

  const rootHiddenCount = useMemo(
    () =>
      rows.length === 0 && tree.length > 0
        ? splitOutOfViewNodes(tree, showOutOfView).hiddenCount
        : 0,
    [rows.length, tree, showOutOfView]
  );

  const renderRow = (row: FilesTreeRow, index: number) => {
    if (row.kind === "node") {
      return (
        <FilesTreeNode
          key={row.key}
          rowKey={row.key}
          changeActions={changeActions}
          onPick={changeActions ? pickRow : undefined}
          isFocusable={index === tabStopIndex}
          node={row.node}
          level={row.level}
          isExpandable={row.isExpandable}
          isOpen={row.isOpen}
          selectedFilePath={selectedFilePath}
          multiSelectedFilePaths={multiSelectedFilePaths}
          selectable={selectable}
          selectionDisabled={selectionDisabled}
          onToggleFolder={onToggleFolder}
          onFileClick={onFileClick}
          onSelectedClick={onSelectedClick}
          onFileMultiSelect={onFileMultiSelect}
          onFileDoubleClick={onFileDoubleClick}
          onAddToView={onAddToView}
          isAddingToView={isAddingToView}
          isVirtualizedRepository={isVirtualizedRepository}
        />
      );
    }
    if (row.kind === "more") {
      return (
        <FilesTreeShowMoreRow
          key={row.key}
          rowKey={row.key}
          isFocusable={index === tabStopIndex}
          level={row.level}
          relativePath={row.relativePath}
          remaining={row.remaining}
          isLoading={row.isLoading}
          onShowMore={onShowMore}
        />
      );
    }
    return (
      <FilesTreePlaceholderRow
        key={row.key}
        level={row.level}
        dimmed={row.kind === "hidden"}
        text={
          row.kind === "hidden"
            ? // Every child is out of view and the toggle is off — not
              // genuinely empty, just fully hidden (ref 25652).
              t("filesTree.outOfView.hiddenChildren", {
                count: row.hiddenCount,
              })
            : t("filesTree.folder.empty")
        }
      />
    );
  };

  return (
    <>
      {isLoading && loadingLabel && (
        <div role="status" css={loadingLabelStyle}>
          <Text variant="paragraphMD" color="secondary">
            {loadingLabel}
          </Text>
        </div>
      )}
      <div
        ref={rootRef}
        css={fileTreeWrapperStyle}
        style={isLoading ? loadingStyle : noPaddingStyle}
        role="tree"
        aria-label={t("filesTree.files")}
        aria-multiselectable={
          changeActions || onFileMultiSelect ? true : undefined
        }
        aria-busy={isLoading || undefined}
        // Rows belong to the last loaded revision; keep keyboard and
        // checkbox focus out, matching the pointerEvents: none above.
        inert={isLoading}
        onFocus={handleTreeFocus}
        onBlur={handleTreeBlur}
        onKeyDown={handleTreeKeyDown}
      >
        {rootHiddenCount > 0 ? (
          // Every root-level entry is out of view and the toggle is off — the
          // empty-view case (ref 25652), not a genuinely empty repository.
          <FilesTreePlaceholderRow
            level={0}
            dimmed
            text={t("filesTree.outOfView.hiddenChildren", {
              count: rootHiddenCount,
            })}
          />
        ) : scrollElement === undefined ? (
          rows.map(renderRow)
        ) : scrollElement ? (
          // Virtualizer reads scrollRef once on mount, so mount it only after the
          // scroll element exists. Pass only the count across the component
          // boundary: React's development profiler recursively enumerates
          // all row props, including the children of each directory.
          <Virtualizer
            ref={virtualizerRef}
            data={{ length: rows.length }}
            itemSize={selectable ? 24 : 22}
            bufferSize={120}
            keepMounted={keepMounted}
            scrollRef={scrollRef}
            startMargin={startMargin}
          >
            {(_, index) => renderRow(rows[index], index)}
          </Virtualizer>
        ) : null}
      </div>
    </>
  );
};
