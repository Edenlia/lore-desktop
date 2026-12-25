// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { themeVars } from "@epicgames/eds-react";
import { BranchSwitcherConnected } from "@renderer/components/connected/BranchSwitcherConnected";
import { NavigationTabsConnected } from "@renderer/components/connected/NavigationTabsConnected";
import { PushButtonConnected } from "@renderer/components/connected/PushButtonConnected";
import { RepositoryBreadcrumbConnected } from "@renderer/components/connected/RepositoryBreadcrumbConnected";
import { RepositoryNameConnected } from "@renderer/components/connected/RepositoryNameConnected";
import { RepositorySettingsConnected } from "@renderer/components/connected/RepositorySettingsConnected";
import { SettingsMenuConnected } from "@renderer/components/connected/SettingsMenuConnected";
import { SyncButtonConnected } from "@renderer/components/connected/SyncButtonConnected";
import { ValidatedRepoRouteConnected } from "@renderer/components/connected/ValidatedRepoRouteConnected";
import { ViewPillConnected } from "@renderer/components/connected/ViewPillConnected";
import { OverridableSlot } from "@renderer/components/plugins/OverridableSlot";
import { PluginPageHost } from "@renderer/components/plugins/PluginPageHost";
import { loreLoadRepository } from "@renderer/state/actions/loreLoadRepository";
import { repositoryRouteExited } from "@renderer/state/actions/repositoryRouteExited";
import {
  useAppDispatch,
  useAppSelector,
  useAppStore,
} from "@renderer/state/hooks";
import {
  currentRepositoryScanCommandIdSelector,
  lastLoadedRepositoryRepositoryPathSelector,
} from "@renderer/state/selectors/lastLoadedRepositorySelector";
import { repositoryWriteInFlightSelector } from "@renderer/state/selectors/repositoryWriteInFlightSelector";
import { spacing } from "@renderer/theme/spacing";
import {
  cancelDeferredUnload,
  unloadWhenWritesSettle,
} from "@renderer/utils/deferredRepositoryUnload";
import { cancelReads } from "@renderer/utils/loreReadCancellation";
import { markMarkdownImageRepositoryClosed } from "@renderer/utils/markdownImageGeneration";
import {
  clearSkippedCheckDirty,
  getRepositoryRouteMountCount,
  hasSkippedCheckDirty,
  markRepositoryRouteActive,
  markRepositoryRouteExited,
} from "@renderer/utils/repositoryRouteSession";
import { useEffect, useRef } from "react";
import { Outlet } from "react-router-dom";

import type { CssProps } from "@renderer/theme/styles";

const repositoryLayoutWrapperStyle: CssProps = {
  display: "flex",
  flexDirection: "column",
  height: "100%",
};

const repositoryHeaderStyle: CssProps = {
  paddingTop: spacing(1),
  borderBottom: `1px solid ${themeVars.color.border.subtle}`,
};

const repositoryTitleRowStyle: CssProps = {
  display: "grid",
  gridTemplateColumns: "var(--repository-sidebar-width, 20%) minmax(0, 1fr)",
  alignItems: "center",
};

const buttonsWrapperStyle: CssProps = {
  display: "flex",
  alignItems: "center",
  gap: themeVars.size.dimension[6],
  margin: spacing(0.5, 2),
  justifyContent: "space-between",
};

const leftButtonsStyle: CssProps = {
  display: "flex",
  alignItems: "center",
  gap: themeVars.size.dimension[6],
};

const rightButtonsStyle: CssProps = {
  display: "flex",
  alignItems: "center",
  gap: themeVars.size.dimension[6],
};

export const repositoryContentStyle: CssProps = {
  display: "flex",
  flexDirection: "row",
  flex: "1 1 auto",
  minHeight: 0,
  height: "100%",
};

export const RepositoryRouteLayout = () => {
  // Read through a ref so the unmount cleanup sees the id in flight at that
  // moment, not the one captured when the layout mounted.
  const scanCommandId = useAppSelector(currentRepositoryScanCommandIdSelector);
  const scanCommandIdRef = useRef(scanCommandId);
  scanCommandIdRef.current = scanCommandId;
  // Keys the pill: repo id is shared across local clones, so remount on
  // path change, not id, to drop stale popover state across switches.
  const repositoryPath = useAppSelector(
    lastLoadedRepositoryRepositoryPathSelector
  );

  const dispatch = useAppDispatch();
  const store = useAppStore();
  useEffect(() => {
    cancelDeferredUnload();
    markRepositoryRouteActive();
    const mount = getRepositoryRouteMountCount();
    const closeRepository = () => {
      markRepositoryRouteExited();
      dispatch(repositoryRouteExited());
      // Closing the repository supersedes its in-flight reads — nothing is left
      // to display them, and branchList holds its queue key for seconds (4.7s
      // measured), delaying the next repository's reads. Repo *switch* keeps
      // this layout mounted, so it is handled in loreLoadRepository instead.
      // Unscoped by path: one repository is open at a time, so every read in
      // these two domains belongs to the one being closed. repositoryStatus is
      // deliberately absent — its reads also register for activate:false
      // refreshes of OTHER repositories, and a leftover one costs ~250ms of a
      // slot, not seconds.
      cancelReads("branchList");
      cancelReads("revisionHistory");
      // Cancelled by commandId rather than through the read registry — see
      // cancelRepositoryScans. Only the closing repository's scan can be in
      // flight here, so the id from the store is the one to stop.
      if (scanCommandIdRef.current) {
        window.api.loreCancel(scanCommandIdRef.current);
      }
      markMarkdownImageRepositoryClosed();
      unloadWhenWritesSettle({
        isWriteInFlight: () =>
          repositoryWriteInFlightSelector(store.getState()),
        subscribe: store.subscribe,
        unload: () => void window.api.unloadRepository(),
      });
    };
    // Fast Refresh and Strict Mode replay cleanup and setup in one turn.
    // A false exit also disables watcher refreshes until the next real load.
    return () => {
      queueMicrotask(() => {
        if (mount === getRepositoryRouteMountCount()) closeRepository();
      });
    };
  }, [dispatch, store]);

  // Keyed on the active path so an in-place switch back to a marked repository
  // replays the recheck; the marker is cleared only once the recheck succeeds.
  useEffect(() => {
    if (!repositoryPath || !hasSkippedCheckDirty(repositoryPath)) return;
    dispatch(
      loreLoadRepository({
        path: repositoryPath,
        background: true,
        respectRouteExit: true,
        statusArgs: { staged: true, checkDirty: true },
      })
    )
      .unwrap()
      .then(() => clearSkippedCheckDirty(repositoryPath))
      .catch(() => undefined);
  }, [dispatch, repositoryPath]);

  return (
    <ValidatedRepoRouteConnected>
      <div css={repositoryLayoutWrapperStyle} data-repository-layout="">
        <div css={repositoryHeaderStyle}>
          <div css={buttonsWrapperStyle}>
            {/* toolbar.main slot — wrapper outside so contributions stay in one flex child */}
            <div css={leftButtonsStyle}>
              <OverridableSlot tag="toolbar.main">
                <RepositoryBreadcrumbConnected />
                <BranchSwitcherConnected />
                <SyncButtonConnected />
                <PushButtonConnected />
                <ViewPillConnected key={repositoryPath} />
              </OverridableSlot>
            </div>
            {/* toolbar.right slot — wrapper outside so contributions stay in one flex child */}
            <div css={rightButtonsStyle}>
              <OverridableSlot tag="toolbar.right">
                <RepositorySettingsConnected />
                <SettingsMenuConnected />
              </OverridableSlot>
            </div>
          </div>
          <div css={repositoryTitleRowStyle}>
            <RepositoryNameConnected />
            <div
              css={{
                minWidth: 0,
                overflowX: "auto",
                "& > div": { width: "max-content" },
              }}
            >
              <NavigationTabsConnected />
            </div>
          </div>
        </div>
        <PluginPageHost>
          <Outlet />
        </PluginPageHost>
      </div>
    </ValidatedRepoRouteConnected>
  );
};
