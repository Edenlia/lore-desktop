// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { Tag, Text } from "@epicgames/eds-react";
import { SubmitChangesFormConnected } from "@renderer/components/connected/SubmitChangesFormConnected";
import { SubmitFlowFilesTreeConnected } from "@renderer/components/connected/SubmitFlowFilesTreeConnected";
import { SubmitFlowHeaderMenuConnected } from "@renderer/components/connected/SubmitFlowHeaderMenuConnected";
import { FilesTreeSkeleton } from "@renderer/components/FilesTreeSkeleton";
import { useResizable } from "@renderer/hooks/useResizable";
import { useAppSelector } from "@renderer/state/hooks";
import { lastLoadedRepositoryChangesCountSelector } from "@renderer/state/selectors/lastLoadedRepositoryChangesCountSelector";
import { lastLoadedRepositoryIdSelector } from "@renderer/state/selectors/lastLoadedRepositorySelector";
import { spacing } from "@renderer/theme/spacing";
import { resizeHandleStyle } from "@renderer/theme/styles";
import { Suspense, useState } from "react";
import { useTranslation } from "react-i18next";

import type { CssProps } from "@renderer/theme/styles";

const filesTreeWrapperStyle: CssProps = {
  display: "flex",
  flexDirection: "column",
  height: "100%",
  minHeight: 0,
  overflow: "hidden",
  padding: spacing(0, 1),
};

const changesHeaderStyle: CssProps = {
  padding: spacing(),
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
};

const changesHeaderLeftSideStyle: CssProps = {
  display: "flex",
  alignItems: "center",
  gap: spacing(),
};

const filesTreeStyle: CssProps = {
  position: "relative",
  display: "flex",
  flexDirection: "column",
  overflowY: "auto",
  overflowX: "hidden",
  flex: "1 1 auto",
  minHeight: 0,
  alignItems: "flex-start",
};

const handleWrapperStyle: CssProps = {
  position: "relative",
  flexShrink: 1,
  flexGrow: 0,
  flex: "0 0 auto",
};

const horizontalHandleStyle: CssProps = {
  width: "100%",
  height: spacing(0.5),
  cursor: "row-resize",
  zIndex: 1,
  touchAction: "none",
  userSelect: "none",
};

const filesTreeCtasWrapperStyle: CssProps = {
  position: "relative",
  flex: "0 0 auto",
  padding: spacing(2),
  height: "100%",
  boxSizing: "border-box",
};

const SUBMIT_FORM_MIN_HEIGHT = 265;
const SUBMIT_FORM_MAX_HEIGHT = 600;

export const SubmitFlowSidebarConnected = () => {
  const { t } = useTranslation();
  const changesCount = useAppSelector(lastLoadedRepositoryChangesCountSelector);
  const repositoryId = useAppSelector(lastLoadedRepositoryIdSelector);
  const { targetRef: submitFormRef, handleProps } = useResizable({
    axis: "vertical",
    edge: "start",
    min: SUBMIT_FORM_MIN_HEIGHT,
    max: SUBMIT_FORM_MAX_HEIGHT,
  });
  const [treeScrollElement, setTreeScrollElement] =
    useState<HTMLDivElement | null>(null);

  return (
    <>
      <div css={filesTreeWrapperStyle}>
        <div css={changesHeaderStyle}>
          <div css={changesHeaderLeftSideStyle}>
            <Text variant="headingSM">{t("submit.filesTree.header")}</Text>
            <Tag label={changesCount} size="sm" />
          </div>
          <SubmitFlowHeaderMenuConnected />
        </div>
        <div css={filesTreeStyle} ref={setTreeScrollElement}>
          <Suspense fallback={<FilesTreeSkeleton />}>
            <SubmitFlowFilesTreeConnected scrollElement={treeScrollElement} />
          </Suspense>
        </div>
        <div ref={submitFormRef}>
          <div css={handleWrapperStyle}>
            <div
              {...handleProps}
              css={[resizeHandleStyle, horizontalHandleStyle]}
              aria-label={t("submit.resizeAriaLabel")}
            />
          </div>
          <div css={filesTreeCtasWrapperStyle}>
            {/* Keyed so a repository switch remounts the form: its refs, draft
                seed and in-flight commit callback belong to one repository. */}
            <SubmitChangesFormConnected key={repositoryId} />
          </div>
        </div>
      </div>
    </>
  );
};
