// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  BranchIcon,
  CommitIcon,
  FileIcon,
  ClockIcon,
} from "@epicgames/eds-react";
import { NavigationTabs } from "@renderer/components/NavigationTabs";
import { resolveIcon } from "@renderer/components/plugins/iconRegistry";
import { useAppSelector } from "@renderer/state/hooks";
import { lastLoadedRepositoryChangesCountSelector } from "@renderer/state/selectors/lastLoadedRepositoryChangesCountSelector";
import {
  lastLoadedRepositoryBranchNameSelector,
  lastLoadedRepositoryIdSelector,
} from "@renderer/state/selectors/lastLoadedRepositorySelector";
import { useRepositoryTabs } from "@renderer/state/selectors/repositoryTabsSelector";
import {
  buildBranchesUrl,
  buildSubmitFlowUrl,
  buildFileBrowserUrl,
  buildRevisionsUrl,
  matchPluginPagePath,
  safeDecode,
} from "@renderer/utils/urlHelpers";
import { cloneElement, isValidElement, useEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useLocation, useNavigate } from "react-router-dom";

import type { CssProps } from "@renderer/theme/styles";
import type { ReactElement, ReactNode } from "react";

// width and height are set explicitly because size prop cannot override the icons size inside the Tab component
const iconCss: CssProps = {
  width: "20px",
  height: "20px",
};

// resolveIcon renders a lazy wrapper with no props, so the EDS icon falls
// back to its 24px default and outsizes the built-in tabs' 20px icons.
// Re-clone to apply the same `size` + `iconCss` clamp the built-ins get.
function resolveTabIcon(name: string | undefined, pluginId: string): ReactNode {
  const node = resolveIcon(name, pluginId);
  if (!isValidElement(node)) return node;
  return cloneElement(node as ReactElement<{ size?: number; css?: CssProps }>, {
    size: 20,
    css: iconCss,
  });
}

export const NavigationTabsConnected = () => {
  const { t } = useTranslation();
  const location = useLocation();
  const navigate = useNavigate();
  const repoId = useAppSelector(lastLoadedRepositoryIdSelector) ?? "";
  const branchName =
    useAppSelector(lastLoadedRepositoryBranchNameSelector) ?? "";

  // Args object feeding the hook. Built-in icon nodes are constructed here
  // (where @epicgames/eds-react is already imported) and handed down so the
  // selector module stays free of @epicgames/eds-react.
  const selectorArgs = useMemo(
    () => ({
      repoId,
      branchName,
      fileBrowserIcon: <FileIcon size={20} css={iconCss} />,
      revisionsIcon: <ClockIcon size={20} css={iconCss} />,
      branchesIcon: <BranchIcon size={20} css={iconCss} />,
      fileBrowserLabel: t("navigation.workspace"),
      revisionsLabel: t("navigation.history"),
      branchesLabel: t("branches"),
      fileBrowserPath: buildFileBrowserUrl(repoId, branchName),
      revisionsPath: buildRevisionsUrl(repoId),
      branchesPath: buildBranchesUrl(repoId),
      branchesViewLabel: t("branchesListView"),
      branchesViewDescription: t("branchesListViewDescription"),
      resolveIcon: resolveTabIcon,
    }),
    [repoId, branchName, t]
  );

  const groups = useRepositoryTabs(selectorArgs);

  const openPluginId = useMemo(() => {
    // The router half-decodes the param ("%40lore/branch-explorer"), so it
    // needs a second decode to match the stored plugin id.
    const raw = matchPluginPagePath(location.pathname)?.params.pluginId;
    return safeDecode(raw) ?? null;
  }, [location.pathname]);
  const isOpenPluginDisabled = useAppSelector((state) =>
    openPluginId === null
      ? false
      : state.pluginsScreen.records.some(
          (record) => record.id === openPluginId && record.userDisabled
        )
  );

  // Key on userDisabled, not on the contribution leaving the registry: a
  // reload drops and re-adds contributions and must not navigate.
  useEffect(() => {
    if (!isOpenPluginDisabled || !repoId) return;
    navigate(buildBranchesUrl(repoId), { replace: true });
  }, [isOpenPluginDisabled, repoId, navigate]);

  const count = useAppSelector(lastLoadedRepositoryChangesCountSelector);
  const tabsData = useMemo(
    () =>
      groups
        .filter((group) => group.id !== "branches")
        .flatMap((group) => {
          const branches = groups.find((g) => g.id === "branches");
          const views =
            group.id === "revisions" && branches
              ? [
                  ...group.views,
                  ...branches.views.map((v) => ({
                    ...v,
                    label:
                      branches.views.length === 1 ? branches.label : v.label,
                  })),
                ]
              : group.views;
          const tab = {
            label: group.label,
            // The tab navigates to the group's default (first) view.
            path: group.views[0].path,
            icon: group.icon,
            views:
              views.length > 1
                ? views.map((view) => ({
                    label: view.label,
                    path: view.path,
                    description: view.description,
                  }))
                : undefined,
          };
          return group.id === "file-browser"
            ? [
                tab,
                {
                  label:
                    t("submit.filesTree.header") +
                    (count ? " (" + count + ")" : ""),
                  path: buildSubmitFlowUrl(repoId),
                  icon: <CommitIcon size={20} css={iconCss} />,
                  views: undefined,
                },
              ]
            : [tab];
        }),
    [groups, count, repoId, t]
  );

  return <NavigationTabs tabsData={tabsData} currentPath={location.pathname} />;
};
