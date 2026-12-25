// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  BranchIcon,
  BulletListIcon,
  Tag,
  Text,
  themeVars,
} from "@epicgames/eds-react";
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
  overflow: "hidden",
  flex: "1 1 auto",
  minHeight: 0,
  alignItems: "stretch",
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
  const [flat, setFlat] = useState(
    () => localStorage.getItem("changes.view") === "list"
  );

  return (
    <>
      <div css={filesTreeWrapperStyle}>
        <div css={changesHeaderStyle}>
          <div css={changesHeaderLeftSideStyle}>
            <Text variant="headingSM">{t("submit.filesTree.header")}</Text>
            <Tag label={changesCount} size="sm" />
          </div>
          <div css={{ display: "flex", alignItems: "center", gap: spacing() }}>
            <div
              role="group"
              aria-label={t("submit.view.label")}
              css={{
                display: "flex",
                gap: 2,
                padding: 2,
                borderRadius: 5,
                background: themeVars.color.background.fill.faint,
                "& button": {
                  display: "flex",
                  alignItems: "center",
                  gap: 4,
                  border: 0,
                  background: "transparent",
                  borderRadius: 4,
                  color: "inherit",
                  padding: "3px 7px",
                  cursor: "pointer",
                  fontSize: 12,
                },
                "& button:hover": {
                  background: themeVars.color.background.fill.subtle.hover,
                },
                "& button[aria-pressed=true]": {
                  background: themeVars.color.background.elevated.medium,
                  color: themeVars.color.foreground.accent,
                },
              }}
            >
              {(["list", "tree"] as const).map((mode) => (
                <button
                  type="button"
                  key={mode}
                  aria-pressed={flat === (mode === "list")}
                  onClick={() => {
                    setFlat(mode === "list");
                    localStorage.setItem("changes.view", mode);
                  }}
                >
                  {mode === "list" ? (
                    <BulletListIcon size={14} />
                  ) : (
                    <BranchIcon size={14} />
                  )}
                  {t(mode === "list" ? "submit.view.list" : "submit.view.tree")}
                </button>
              ))}
            </div>
            <SubmitFlowHeaderMenuConnected />
          </div>
        </div>
        <div css={filesTreeStyle}>
          <Suspense fallback={<FilesTreeSkeleton />}>
            <SubmitFlowFilesTreeConnected key={repositoryId} flat={flat} />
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
