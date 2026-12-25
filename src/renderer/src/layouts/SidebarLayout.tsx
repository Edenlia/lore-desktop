// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { Text, themeVars } from "@epicgames/eds-react";
import { OverridableSlot } from "@renderer/components/plugins/OverridableSlot";
import { useResizable } from "@renderer/hooks/useResizable";
import { centeredBoxStyle, resizeHandleStyle } from "@renderer/theme/styles";
import { initialSettings } from "@renderer/utils/appSettings";
import { Suspense, use, useLayoutEffect } from "react";
import { useTranslation } from "react-i18next";

import type { CssProps } from "@renderer/theme/styles";
import type { PropsWithChildren, ReactNode } from "react";

export interface ISidebarLayoutProps {
  sidebar: React.ReactNode;
  nested?: boolean;
  contentHeader?: ReactNode;
}

const sidebarStyle: CssProps = {
  width: "20%",
  borderRight: `1px solid ${themeVars.color.border.subtle}`,
  height: "100%",
  display: "flex",
  flexDirection: "column",
  flexShrink: 0,
};

const SIDEBAR_MIN_WIDTH = { windowFraction: 0.15 };
const SIDEBAR_MAX_WIDTH = { windowFraction: 0.4 };

const contentWrapperStyle: CssProps = {
  position: "relative",
  height: "100%",
  flexShrink: 1,
  flexGrow: 0,
};

// Flex column: optional header at natural height + scroll region beneath.
// Column itself does not scroll — only contentScrollStyle does.
const contentStyle: CssProps = {
  flex: "1 1 0",
  minWidth: 0,
  display: "flex",
  flexDirection: "column",
  minHeight: 0,
  overflow: "hidden",
  contain: "strict",
};

// Scroll region for page content. Bounds children's height: 100% so they
// size correctly with or without a contentHeader.
const contentScrollStyle: CssProps = {
  flex: 1,
  minHeight: 0,
  overflow: "auto",
  willChange: "scroll-position",
};

export const SidebarLayout = ({
  children,
  nested = false,
  sidebar,
  contentHeader,
}: PropsWithChildren<ISidebarLayoutProps>) => {
  const { t } = useTranslation();
  const appSettings = use(initialSettings);
  const { targetRef: sidebarRef, handleProps } = useResizable({
    axis: "horizontal",
    edge: "end",
    min: SIDEBAR_MIN_WIDTH,
    max: SIDEBAR_MAX_WIDTH,
    settingKey: nested ? undefined : "fileBrowserSidebarWidth",
    initialSize: nested ? undefined : appSettings.fileBrowserSidebarWidth,
  });

  useLayoutEffect(() => {
    const sidebar = sidebarRef.current;
    const layout = sidebar?.closest<HTMLElement>("[data-repository-layout]");
    if (nested || !sidebar || !layout) return;
    // The submit panel has its own resize handle. Only the outer tree anchors the tabs.
    const observer = new ResizeObserver(([entry]) => {
      const width = entry.borderBoxSize[0]?.inlineSize;
      if (width)
        layout.style.setProperty("--repository-sidebar-width", width + "px");
    });
    observer.observe(sidebar, { box: "border-box" });
    return () => {
      observer.disconnect();
      layout.style.removeProperty("--repository-sidebar-width");
    };
  }, [sidebarRef, nested]);

  return (
    <>
      <div
        ref={sidebarRef}
        css={[
          sidebarStyle,
          nested && { width: "clamp(260px, 25vw, 490px)", minWidth: 220 },
        ]}
      >
        {sidebar}
      </div>
      <div css={contentWrapperStyle}>
        <div
          {...handleProps}
          css={resizeHandleStyle}
          aria-label={t("sidebar.resizeAriaLabel")}
        />
      </div>
      <div css={contentStyle} data-testid="sidebar-layout-content">
        {/* content.header slot — children is the host default */}
        {!nested && (
          <OverridableSlot tag="content.header">
            {contentHeader}
          </OverridableSlot>
        )}
        <div css={contentScrollStyle}>
          <Suspense
            fallback={
              <div css={centeredBoxStyle}>
                <Text variant="uiMD">{t("sidebar.loading")}</Text>
              </div>
            }
          >
            {children}
          </Suspense>
        </div>
      </div>
    </>
  );
};
