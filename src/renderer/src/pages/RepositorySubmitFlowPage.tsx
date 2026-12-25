// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { ProgressIndicator } from "@epicgames/eds-react";
import { FilesTreeFileConnected } from "@renderer/components/connected/FilesTreeFileConnected";
import { SubmitFlowSidebarConnected } from "@renderer/components/connected/SubmitFlowSidebarConnected";
import { repositoryContentStyle } from "@renderer/layouts/RepositoryRouteLayout";
import { SidebarLayout } from "@renderer/layouts/SidebarLayout";
import { centeredBoxStyle } from "@renderer/theme/styles";
import { Suspense } from "react";
import { useTranslation } from "react-i18next";

export const RepositorySubmitFlowPage = () => {
  const { t } = useTranslation();
  return (
    <div css={repositoryContentStyle}>
      <Suspense
        fallback={
          <div css={centeredBoxStyle}>
            <ProgressIndicator label={t("filesTree.loading")} />
          </div>
        }
      >
        <SidebarLayout nested sidebar={<SubmitFlowSidebarConnected />}>
          <FilesTreeFileConnected compare />
        </SidebarLayout>
      </Suspense>
    </div>
  );
};
