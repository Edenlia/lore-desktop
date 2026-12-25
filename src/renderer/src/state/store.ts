// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import deepmerge from "@fastify/deepmerge";
import { combineReducers, configureStore } from "@reduxjs/toolkit";
import config from "@shared/config";
import { createHashHistory } from "history";
import { createReduxHistoryContext } from "redux-first-history";

import {
  filesTreeLoadFile,
  filesTreeLoadFileContentRead,
} from "./actions/filesTreeLoadFile";
import { hydrateState } from "./actions/hydrateState";
import { loreFileWrite } from "./actions/loreFileWrite";
import { loreRepositoryViewDryRun } from "./actions/loreRepositoryViewDryRun";
import { resetState } from "./actions/resetState";
import { scopedStateRestored } from "./actions/scopedStateRestored";
import { autoUpdatesMiddleware } from "./middlewares/autoUpdatesMiddleware";
import { backgroundFailureMiddleware } from "./middlewares/backgroundFailureMiddleware";
import { backgroundProcessesMiddleware } from "./middlewares/backgroundProcessesMiddleware";
import { branchListMiddleware } from "./middlewares/branchListMiddleware";
import { branchMergeAlertMiddleware } from "./middlewares/branchMergeAlertMiddleware";
import { branchPushMiddleware } from "./middlewares/branchPushMiddleware";
import { branchSwitchMiddleware } from "./middlewares/branchSwitchMiddleware";
import { conflictAlertMiddleware } from "./middlewares/conflictAlertMiddleware";
import { conflictBranchTrackingMiddleware } from "./middlewares/conflictBranchTrackingMiddleware";
import { conflictFileWriteMiddleware } from "./middlewares/conflictFileWriteMiddleware";
import { filesTreeMiddleware } from "./middlewares/filesTreeMiddleware";
import { longRunningOperationsMiddleware } from "./middlewares/longRunningOperationsMiddleware";
import { loreMiddleware } from "./middlewares/loreMiddleware";
import { observabilityConsentMiddleware } from "./middlewares/observabilityConsentMiddleware";
import { observabilityContextMiddleware } from "./middlewares/observabilityContextMiddleware";
import { orgPluginLifecycleMiddleware } from "./middlewares/orgPluginLifecycleMiddleware";
import { pendingViewApplyPersistMiddleware } from "./middlewares/pendingViewApplyPersistMiddleware";
import { pluginPageActivationMiddleware } from "./middlewares/pluginPageActivationMiddleware";
import { getRendererPluginRuntime } from "../plugins/RendererPluginRuntime";
import { pluginsScreenMiddleware } from "./middlewares/pluginsScreenMiddleware";
import { refreshRepositoryStatusMiddleware } from "./middlewares/refreshRepositoryStatusMiddleware";
import { refreshRevisionsMiddleware } from "./middlewares/refreshRevisionsMiddleware";
import { remoteBranchesAlertMiddleware } from "./middlewares/remoteBranchesAlertMiddleware";
import { remoteStatusFocusRefreshMiddleware } from "./middlewares/remoteStatusFocusRefreshMiddleware";
import { repoLastUpdatedMiddleware } from "./middlewares/repoLastUpdatedMiddleware";
import { repositoryCreatorResolverMiddleware } from "./middlewares/repositoryCreatorResolverMiddleware";
import { repositoryFsMiddleware } from "./middlewares/repositoryFsMiddleware";
import { repositoryImportAlertMiddleware } from "./middlewares/repositoryImportAlertMiddleware";
import { repositoryLockAlertMiddleware } from "./middlewares/repositoryLockAlertMiddleware";
import { repositoryMetadataMissingAlertMiddleware } from "./middlewares/repositoryMetadataMissingAlertMiddleware";
import { repositoryMetaMiddleware } from "./middlewares/repositoryMetaMiddleware";
import { repositoryStatePruneMiddleware } from "./middlewares/repositoryStatePruneMiddleware";
import { repoSwitchMiddleware } from "./middlewares/repoSwitchMiddleware";
import { revisionsNavigationMiddleware } from "./middlewares/revisionsNavigationMiddleware";
import { scanRepositoryMiddleware } from "./middlewares/scanRepositoryMiddleware";
import { signedOutAlertMiddleware } from "./middlewares/signedOutAlertMiddleware";
import { uefnDialogMiddleware } from "./middlewares/uefnDialogMiddleware";
import { usersResolverMiddleware } from "./middlewares/usersResolverMiddleware";
import { watcherExcludeMiddleware } from "./middlewares/watcherExcludeMiddleware";
import { resetPersistedSlices } from "./resetPersistedSlices";
import { restoreScopedSlices } from "./restoreScopedSlices";
import alertBannersReducer, {
  addAlertBanner,
} from "./slices/alertBannersSlice";
import archivedBranchesReducer from "./slices/archivedBranchesSlice";
import authReducer from "./slices/authSlice";
import backgroundProcessesReducer from "./slices/backgroundProcessesSlice";
import branchesReducer from "./slices/branchesSlice";
import cloneReducer from "./slices/cloneSlice";
import confirmationDialogReducer, {
  setConfirmationDialogState,
} from "./slices/confirmationDialogSlice";
import filesTreeSlice from "./slices/filesTreeSlice";
import globalReducer from "./slices/globalSlice";
import localChangesDialogReducer from "./slices/localChangesDialogSlice";
import longRunningOperationsReducer from "./slices/longRunningOperationsSlice";
import observabilityReducer from "./slices/observabilitySlice";
import orgsReducer from "./slices/orgsSlice";
import pendingViewApplyReducer from "./slices/pendingViewApplySlice";
import performanceSettingsReducer from "./slices/performanceSettingsSlice";
import pluginContributionsReducer from "./slices/pluginContributionsSlice";
import pluginsScreenReducer from "./slices/pluginsScreenSlice";
import repositoriesReducer from "./slices/repositoriesSlice";
import { repositoryConnectionReducer } from "./slices/repositoryConnection";
import repositoryViewModalReducer from "./slices/repositoryViewModalSlice";
import repositoryViewReducer from "./slices/repositoryViewSlice";
import revisionsReducer from "./slices/revisionsSlice";
import serversReducer from "./slices/serversSlice";
import submitFlowReducer from "./slices/submitFlowSlice";
import uefnDialogReducer from "./slices/uefnDialogSlice";
import updatesReducer from "./slices/updatesSlice";
import usersReducer from "./slices/usersSlice";
import workspaceViewRequestReducer from "./slices/workspaceViewRequestSlice";

import type { PayloadAction } from "@reduxjs/toolkit";

// Resolved before configureStore so its middleware can be spread into the
// chain; the store is bound back onto the runtime afterwards so the bridge
// middleware can reach store.subscribe (which storeApi does not expose).
const pluginRuntime = getRendererPluginRuntime();

const { routerMiddleware, routerReducer, createReduxHistory } =
  createReduxHistoryContext({
    history: createHashHistory(),
  });

const combinedReducer = combineReducers({
  global: globalReducer,
  auth: authReducer,
  users: usersReducer,
  router: routerReducer,
  orgs: orgsReducer,
  repositories: repositoriesReducer,
  repositoryConnection: repositoryConnectionReducer,
  repositoryView: repositoryViewReducer,
  repositoryViewModal: repositoryViewModalReducer,
  pendingViewApply: pendingViewApplyReducer,
  branches: branchesReducer,
  archivedBranches: archivedBranchesReducer,
  revisions: revisionsReducer,
  filesTree: filesTreeSlice,
  clone: cloneReducer,
  confirmationDialog: confirmationDialogReducer,
  backgroundProcesses: backgroundProcessesReducer,
  longRunningOperations: longRunningOperationsReducer,
  submitFlow: submitFlowReducer,
  alertBanners: alertBannersReducer,
  updates: updatesReducer,
  servers: serversReducer,
  pluginContributions: pluginContributionsReducer,
  pluginsScreen: pluginsScreenReducer,
  uefnDialog: uefnDialogReducer,
  localChangesDialog: localChangesDialogReducer,
  workspaceViewRequest: workspaceViewRequestReducer,
  observability: observabilityReducer,
  performanceSettings: performanceSettingsReducer,
  // add other reducers here
});

const knownReducerKeys = new Set(
  Object.keys(combinedReducer(undefined as never, { type: "@@INIT" }))
);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const rootReducer = (state: any, action: PayloadAction<unknown>) => {
  if (hydrateState.match(action)) {
    const payload = action.payload as Record<string, unknown>;
    const sanitized = Object.fromEntries(
      Object.entries(payload).filter(([key]) => knownReducerKeys.has(key))
    );
    return deepmerge()(state, sanitized) as RootState;
  }

  if (scopedStateRestored.match(action)) {
    return restoreScopedSlices(
      state,
      action.payload,
      combinedReducer(undefined, action)
    );
  }

  if (resetState.match(action)) {
    return resetPersistedSlices(state, combinedReducer(undefined, action));
  }

  return combinedReducer(state, action);
};

export const store = configureStore({
  reducer: rootReducer,
  middleware: (getDefaultMiddleware) =>
    getDefaultMiddleware({
      serializableCheck: {
        // Without this the ignoredPaths below do almost nothing. RTK caches
        // "already verified" subtrees in a WeakSet, and the pass that fills it
        // (isNestedFrozen) deep-walks the *ignored* subtree anyway. Measured on
        // a large-repository repro (50k nodes in filesTree.list, 50k statusFiles in
        // repositories.list): 1.69 ms/dispatch with the cache on, 0.01 ms with
        // it off — the ignores only take effect once the cache is disabled.
        // Everything large is ignored by path, so there is nothing left for the
        // cache to save.
        disableCache: true,
        ignoredActions: [
          // FsFile.content is an ArrayBuffer
          filesTreeLoadFile.pending.type,
          filesTreeLoadFile.fulfilled.type,
          filesTreeLoadFile.rejected.type,
          filesTreeLoadFileContentRead.type,
          loreFileWrite.pending.type,
          loreFileWrite.fulfilled.type,
          loreFileWrite.rejected.type,
          // Arg carries the onChangesFound callback
          loreRepositoryViewDryRun.pending.type,
          loreRepositoryViewDryRun.fulfilled.type,
          loreRepositoryViewDryRun.rejected.type,
          // Payload contains ReactNode and ReactElement
          addAlertBanner.type,
          // Payload contains ReactNode and function callbacks
          setConfirmationDialogState.type,
        ],
        ignoredPaths: [
          // FsFile.content (ArrayBuffer) and LoreFileDiffEventData
          "filesTree.files",
          // ReactNode message and ReactElement link
          "alertBanners.alerts",
          // ReactNode content and onCancel/onConfirm callbacks
          "confirmationDialog",
          // Large per-branch revision history. On big repos this slice holds
          // thousands of entries; deep-scanning it on every dispatch makes the
          // dev-only check cost O(state) per action (quadratic as it grows).
          "revisions",
          // Same problem, same shape: one entry per changed file, and one node
          // per file in the tree.
          "repositories.list",
          "filesTree.list",
          // Same shape again: one entry per tracked-tree listing fetched, kept
          // for the same reason filesTree.list is — see that slice's own
          // retention comment.
          "filesTree.trackedChildren",
        ],
      },
      // Excluding the big slices here bought nothing, so only `revisions`
      // remains (it predates this change) plus `filesTree.files`. immutableCheck
      // skips any value for which Object.isFrozen() holds (isImmutableDefault),
      // and Immer auto-freezes everything a reducer produces, so it never
      // descends into filesTree.list or repositories.list either way: measured
      // on a large-repository repro at 1.69 ms/dispatch excluded vs 1.67 ms checked.
      // filesTree.files is the exception: it holds file-content typed arrays,
      // which Immer doesn't freeze, so the check would walk them index by index.
      //
      // Which also means immutableCheck is not what protects the raw read in
      // lastLoadedRepositoryFileTreeSelector (that selector only wraps the
      // array in an Immer draft when there are deletions). The freeze is:
      // state.filesTree.list and its nodes are frozen, so a stray push() or
      // field write throws a TypeError at the mutation site — earlier and
      // louder than a middleware diff, and not dev-only. immutableCheck is
      // kept enabled because excluding it implied a protection trade-off that
      // was never actually being made.
      //
      // lastLoadedRepositoryFileTreeSelector.noMutation.test.ts pins the same
      // contract in CI rather than relying on a dev session to notice.
      immutableCheck: {
        ignoredPaths: ["filesTree.files", "revisions"],
      },
    })
      .concat([routerMiddleware])
      .concat([
        autoUpdatesMiddleware,
        loreMiddleware,
        usersResolverMiddleware,
        repositoryCreatorResolverMiddleware,
        repositoryFsMiddleware,
        repositoryMetaMiddleware,
        filesTreeMiddleware,
        refreshRepositoryStatusMiddleware,
        remoteStatusFocusRefreshMiddleware,
        refreshRevisionsMiddleware,
        revisionsNavigationMiddleware,
        pluginPageActivationMiddleware,
        branchListMiddleware,
        branchPushMiddleware,
        branchMergeAlertMiddleware,
        repositoryImportAlertMiddleware,
        repoLastUpdatedMiddleware,
        repositoryStatePruneMiddleware,
        branchSwitchMiddleware,
        backgroundProcessesMiddleware,
        backgroundFailureMiddleware,
        signedOutAlertMiddleware,
        remoteBranchesAlertMiddleware,
        repositoryLockAlertMiddleware,
        longRunningOperationsMiddleware,
        repositoryMetadataMissingAlertMiddleware,
        conflictAlertMiddleware,
        conflictBranchTrackingMiddleware,
        conflictFileWriteMiddleware,
        repoSwitchMiddleware,
        scanRepositoryMiddleware,
        uefnDialogMiddleware,
        watcherExcludeMiddleware,
        pluginsScreenMiddleware,
        orgPluginLifecycleMiddleware,
        pendingViewApplyPersistMiddleware,
        observabilityConsentMiddleware,
        observabilityContextMiddleware,
        // Plugin runtime: bridge-registry, contributions, and host-event
        // bridge (the single source of plugin-event emit).
        ...pluginRuntime.middlewares,
        // More custom middlewares
      ]),
  devTools: config.reduxDevTools
    ? {
        // Retained states include old status arrays and evicted file buffers.
        maxAge: 50,
      }
    : false,
});

export const history = createReduxHistory(store);
pluginRuntime.bindStore(store);

export type RootState = ReturnType<typeof combinedReducer>;
export type AppDispatch = typeof store.dispatch;
export type AppStore = typeof store;
