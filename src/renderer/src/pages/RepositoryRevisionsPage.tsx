// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import { Button, Text } from "@epicgames/eds-react";
import { ReloadRevisionsButtonConnected } from "@renderer/components/connected/ReloadRevisionsButtonConnected";
import { RevisionsBranchSelectorConnected } from "@renderer/components/connected/RevisionsBranchSelectorConnected";
import { RevisionsHistoryConnected } from "@renderer/components/connected/RevisionsHistoryConnected";
import { FileHistoryConnected } from "@renderer/components/connected/RevisionsHistoryConnected/FileHistoryConnected";
import { REVISIONS_CONTAINER_NAME } from "@renderer/components/RevisionHistoryItem/revisionGridColumns";
import { repositoryContentStyle } from "@renderer/layouts/RepositoryRouteLayout";
import { spacing } from "@renderer/theme/spacing";
import { alignedItemsWithSpacingStyle } from "@renderer/theme/styles";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useSearchParams } from "react-router-dom";

import type { CssProps } from "@renderer/theme/styles";

// Fixed-height column: the header stays put while the list scrolls.
const pageColumnStyle: CssProps = {
  flexDirection: "column",
  minHeight: 0,
};
const pageStyle = [repositoryContentStyle, pageColumnStyle];

const revisionsHeaderWrapperStyle: CssProps = {
  // Matches branches page header margin
  margin: spacing(3.75, 2, 0),
  flexGrow: 0,
};
const revisionsScrollAreaStyle: CssProps = {
  flex: 1,
  minHeight: 0,
  // Size container for the columns' @container breakpoint (panel width).
  containerType: "inline-size",
  containerName: REVISIONS_CONTAINER_NAME,
  overflowY: "auto",
  // Explicit, else overflowY:auto coerces overflowX back to auto.
  overflowX: "hidden",
  margin: spacing(0, 4),
};
const revisionsHeaderFiltersStyle: CssProps = {
  display: "flex",
  flexWrap: "wrap",
  alignItems: "flex-end",
  gap: spacing(2),
  margin: spacing(2, 0),
};

export const RepositoryRevisionsPage = () => {
  const [params, setParams] = useSearchParams();
  const file = params.get("file");
  const { t } = useTranslation();
  const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(
    null
  );

  return (
    <div css={pageStyle}>
      <header css={revisionsHeaderWrapperStyle}>
        <div css={alignedItemsWithSpacingStyle}>
          <Text variant="headingMD">{t("revisions")}</Text>
          {!file && <ReloadRevisionsButtonConnected />}
        </div>
        <div css={revisionsHeaderFiltersStyle}>
          <RevisionsBranchSelectorConnected />
          {file && (
            <div
              css={{
                display: "flex",
                flexDirection: "column",
                gap: spacing(1),
                minWidth: 0,
                flex: "1 1 240px",
              }}
            >
              <Text variant="uiSM" color="secondary">
                {t("revisions.fileFilter")}
              </Text>
              <div css={alignedItemsWithSpacingStyle}>
                <Text
                  variant="uiMDMedium"
                  color="secondary"
                  title={file}
                  noWrap
                  overflow="ellipsis"
                  css={{ userSelect: "text" }}
                >
                  {file}
                </Text>
                <Button
                  variant="ghost"
                  css={{ flexShrink: 0 }}
                  onClick={() => {
                    const updated = new URLSearchParams(params);
                    updated.delete("file");
                    setParams(updated);
                  }}
                >
                  {t("revisions.clearFilter")}
                </Button>
              </div>
            </div>
          )}
        </div>
      </header>
      <div ref={setScrollElement} css={revisionsScrollAreaStyle}>
        {file ? (
          <FileHistoryConnected path={file} scrollElement={scrollElement} />
        ) : (
          <RevisionsHistoryConnected scrollElement={scrollElement} />
        )}
      </div>
    </div>
  );
};
