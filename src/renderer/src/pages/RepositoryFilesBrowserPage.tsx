// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { Text, themeVars } from "@epicgames/eds-react";
import { FilesTreeConnected } from "@renderer/components/connected/FilesTreeConnected";
import { FilesTreeCtasConnected } from "@renderer/components/connected/FilesTreeCtasConnected";
import { FilesTreeHeaderConnected } from "@renderer/components/connected/FilesTreeHeaderConnected";
import { FilesTreeOutOfViewBannerConnected } from "@renderer/components/connected/FilesTreeOutOfViewBannerConnected";
import { ScanRepositoryBannerConnected } from "@renderer/components/connected/ScanRepositoryBannerConnected";
import { OverridableSlot } from "@renderer/components/plugins/OverridableSlot";
import { repositoryContentStyle } from "@renderer/layouts/RepositoryRouteLayout";
import { SidebarLayout } from "@renderer/layouts/SidebarLayout";
import { spacing } from "@renderer/theme/spacing";
import { centeredBoxStyle } from "@renderer/theme/styles";
import { Suspense, useState } from "react";
import { useTranslation } from "react-i18next";
import { Outlet } from "react-router-dom";

import type { CssProps } from "@renderer/theme/styles";

const filesTreeWrapperStyle: CssProps = {
  display: "flex",
  flexDirection: "column",
  height: "100%",
  overflow: "hidden",
};

const filesTreeStyle: CssProps = {
  position: "relative",
  display: "flex",
  flexDirection: "column",
  overflowY: "auto",
  overflowX: "hidden",
  height: "100%",
  alignItems: "flex-start",
};

const filesTreeCtasWrapperStyle: CssProps = {
  position: "relative",
  bottom: 0,
  borderTop: `1px solid ${themeVars.color.border.subtle}`,
};

const filesTreeHeaderStyle: CssProps = {
  display: "flex",
  alignItems: "center",
  padding: spacing(2, 1),
  gap: spacing(),
};

export const RepositoryFilesBrowserPage = () => {
  const { t } = useTranslation();
  const [treeScrollElement, setTreeScrollElement] =
    useState<HTMLDivElement | null>(null);
  return (
    <div css={repositoryContentStyle}>
      <Suspense
        fallback={
          <div css={centeredBoxStyle}>
            <Text variant="uiMD">{t("filesTree.loading")}</Text>
          </div>
        }
      >
        <SidebarLayout
          contentHeader={<ScanRepositoryBannerConnected />}
          sidebar={
            <>
              {/* sidebar.header slot — children is the host default */}
              <OverridableSlot tag="sidebar.header">
                <div css={filesTreeHeaderStyle}>
                  <FilesTreeHeaderConnected />
                </div>
              </OverridableSlot>
              <FilesTreeOutOfViewBannerConnected />
              <div css={filesTreeWrapperStyle}>
                <div
                  css={filesTreeStyle}
                  data-testid="files-tree"
                  ref={setTreeScrollElement}
                >
                  <FilesTreeConnected scrollElement={treeScrollElement} />
                </div>
                {/* sidebar.footer slot — children is the host default */}
                <OverridableSlot tag="sidebar.footer">
                  <div css={filesTreeCtasWrapperStyle}>
                    <FilesTreeCtasConnected />
                  </div>
                </OverridableSlot>
              </div>
            </>
          }
        >
          <Outlet />
        </SidebarLayout>
      </Suspense>
    </div>
  );
};
