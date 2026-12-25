// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { ipcEvent } from "@shared/ipcEvents";
import { contextBridge, ipcRenderer, webUtils } from "electron";

import { createElectronBridge } from "./electronBridge";

import type { LoreRepositoryInstanceVfs } from "@lore-vcs/sdk/types/enums";
import type { AppSettings, RuntimeSettings } from "@shared/appSettings";
import type { ChangelogEntry, UpdateStatus } from "@shared/autoUpdater";
import type { BranchPushBatch } from "@shared/branchPushes";
import type { DescriptionImageResult } from "@shared/descriptionImage";
import type {
  ActiveViewRulesResult,
  DirectoryPickPurpose,
  FsChangeSet,
  FsFile,
  FsListing,
  FsListingOptions,
  OpenDirectoryResult,
  OpenFileOptions,
  OpenFileResult,
  OpenViewFileResult,
  RepositoryActionResult,
  RepositoryMetaChange,
} from "@shared/fs";
import type {
  InProgressCommand,
  InvokeArguments,
  IpcLoreEventBatch,
  LoreInvokeResult,
} from "@shared/invoke";
import type { LoreCancelReason } from "@shared/loreWorker";
import type {
  ObservabilityCapabilities,
  ObservabilityConsentChoice,
  ObservabilityConsentSetResult,
  ObservabilityConsentState,
  ObservabilityOperationOpenRequest,
  ObservabilityRecordPayload,
} from "@shared/observability";
import type {
  PerformanceSettings,
  PerformanceSettingsResult,
  PerformanceSettingsUpdate,
  PerformanceSharedStorePickResult,
} from "@shared/performanceSettings";
import type {
  PluginMgmtChangedPayload,
  PluginMgmtInstallArgs,
  PluginMgmtInspectArgs,
  PluginMgmtInspectResult,
  PluginMgmtInstallProgressPayload,
  PluginMgmtInstallResult,
  PluginMgmtLinkDevResult,
  PluginMgmtListResult,
  PluginMgmtReadmeResult,
  PluginMgmtRevealResult,
  PluginRendererEntryPayload,
  PluginRendererEntryRegisteredPayload,
} from "@shared/plugins/pluginManagementIpc";
import type {
  AdoptReduxStateScopeResult,
  ReduxStateSlices,
  SaveReduxStateSyncResult,
} from "@shared/reduxStateSlices";
import type { IpcRendererEvent } from "electron/main";

export interface RendererTab {
  id: number;
  route: string;
  title: string;
}

export type IpcUnsubscribe = () => void;

export interface Api {
  loreInvoke<T>(args: InvokeArguments<T>): Promise<LoreInvokeResult>;
  // Fire-and-forget: cancel the worker-run command (graceful, kill on quit).
  loreCancel(commandId: string, reason?: LoreCancelReason): void;
  onLoreInvoke(cb: (args: InvokeArguments) => void): IpcUnsubscribe;
  onLoreInvokeEnd(cb: (args: InvokeArguments) => void): IpcUnsubscribe;
  onLoreEvent(cb: (args: IpcLoreEventBatch) => void): IpcUnsubscribe;
  onLoreInFlight(cb: (summary: unknown) => void): IpcUnsubscribe;

  getRepositoryPath(path?: string): Promise<{
    path: string;
    isValidRepositoryPath: boolean;
    isVirtualized: boolean;
  }>;
  // repositoryPath is main's loaded repository the answer is for ("" for none).
  getRepositoryVfsType(): Promise<{
    repositoryPath: string;
    vfsType: LoreRepositoryInstanceVfs;
  }>;
  getPathBasename(path: string): Promise<string>;
  normalizeRepositoryPath(path: string): Promise<string>;
  getRepositoryFs(
    level: number,
    path?: string,
    options?: FsListingOptions
  ): Promise<FsListing>;
  loadRepositoryFile(
    path: string,
    options?: { force?: boolean }
  ): Promise<FsFile>;
  saveRepositoryFile(
    path: string,
    content: string,
    expectedRepositoryPath?: string
  ): Promise<number>;
  downloadRepositoryAsset(path: string): Promise<void>;
  showRepositoryItemInFolder(path: string): Promise<void>;
  openRepositoryItem(path: string): Promise<void>;
  openRepositoryItemWith(path: string): Promise<void>;
  loadRepository(path: string): Promise<boolean>;
  changeRepositoryEndpoint(
    root: string,
    previous: string | null,
    target: string
  ): Promise<boolean>;
  unloadRepository(): Promise<void>;
  getTmpFilesPath(path?: string): Promise<string>;
  loadTmpFile(path: string): Promise<FsFile>;
  loadConflictBackup(path: string): Promise<FsFile>;
  copyRepoFileToTemp(path: string): Promise<void>;
  removeTempFile(path: string): Promise<void>;
  onRepositoryFsChange(cb: (fsChangeSet: FsChangeSet) => void): IpcUnsubscribe;
  onRepositoryFsOverflow(
    cb: (folder: string, unknownContents?: boolean) => void
  ): IpcUnsubscribe;
  // Null when main replays a change it held back during Desktop's own Lore
  // activity: the kinds of that change were not kept.
  onRepositoryMetaChange(
    cb: (change: RepositoryMetaChange | null) => void
  ): IpcUnsubscribe;
  onRepositoryMetadataMissing(cb: () => void): IpcUnsubscribe;
  onBranchPushes(cb: (batch: BranchPushBatch) => void): IpcUnsubscribe;
  setRepositoryExcludedPaths(paths: readonly string[]): Promise<void>;
  addRepositoryToIgnore(
    relativePath: string,
    isDirectory: boolean
  ): Promise<void>;
  // The loaded repository's view; rejects when no repository is loaded.
  getActiveViewRules(): Promise<ActiveViewRulesResult>;
  openLogs(): Promise<void>;

  loadReduxState<S = unknown>(): Promise<S>;
  // Only the slices that changed; main rejects any key it does not persist.
  saveReduxState(slices: ReduxStateSlices): Promise<void>;
  // Blocks until main has written; only for beforeunload, where an async save
  // would not finish.
  saveReduxStateSync(slices: ReduxStateSlices): SaveReduxStateSyncResult;
  // Blocks, so no save can go out between main switching to the loaded
  // repository's saved state and the renderer applying what it returns.
  adoptReduxStateScope(): AdoptReduxStateScopeResult;
  backupReduxState(): Promise<void>;
  loadAppSettings(): Promise<AppSettings>;
  loadRuntimeSettings(): Promise<RuntimeSettings>;
  saveAppSettings(appSettings: AppSettings): Promise<void>;

  // Fire-and-forget (ipcRenderer.send): recording must never block the UI.
  recordObservability(payload: ObservabilityRecordPayload): void;
  openObservabilityOperation(
    request: ObservabilityOperationOpenRequest
  ): Promise<boolean>;
  getObservabilityCapabilities(): Promise<ObservabilityCapabilities>;
  getObservabilityConsent(): Promise<ObservabilityConsentState>;
  setObservabilityConsent(
    choice: ObservabilityConsentChoice
  ): Promise<ObservabilityConsentSetResult>;

  getPerformanceSettings(): Promise<PerformanceSettings>;
  setPerformanceSettings(
    update: PerformanceSettingsUpdate
  ): Promise<PerformanceSettingsResult>;
  pickPerformanceSharedStorePath(): Promise<PerformanceSharedStorePickResult>;

  setConsoleHeight(height: number): void;
  notifyConsoleReady(): void;
  onConsoleReplayInProgress(
    cb: (commands: InProgressCommand[]) => void
  ): IpcUnsubscribe;
  onConsoleReset(cb: () => void): IpcUnsubscribe;
  getConsoleInset(): Promise<number>;
  onConsoleSetInset(cb: (height: number) => void): IpcUnsubscribe;
  setProcessMonitorExpandedInConsole(expanded: boolean): void;
  onSetProcessMonitorExpanded: (
    cb: (expanded: boolean) => void
  ) => IpcUnsubscribe;
  sendProcessesStateToConsole<S = unknown>(state: S): void;
  onProcessesStateUpdate: <S = unknown>(
    cb: (state: S) => void
  ) => IpcUnsubscribe;
  // Main titles the dialog for the purpose and grants only what it is for.
  openDirectory(
    purpose: DirectoryPickPurpose,
    defaultPath?: string
  ): Promise<OpenDirectoryResult>;
  openFile(options?: OpenFileOptions): Promise<OpenFileResult>;
  // Dialog + read + rule-split in main; no path reaches the renderer.
  openViewFile(): Promise<OpenViewFileResult>;
  getDefaultRepositoryLocation(): Promise<string>;
  checkRepositoryExists(path: string): Promise<boolean>;
  // Both take the entry key (getRepositoryEntryKey); main resolves the path.
  deleteRepository(key: string): Promise<RepositoryActionResult>;
  openRepositoryFolder(key: string): Promise<RepositoryActionResult>;
  // For a "not-registered" entry: main asks the user itself before
  // registering the path, then the action can be retried.
  confirmRepositoryAdmission(
    key: string,
    path: string
  ): Promise<RepositoryActionResult>;
  // Rejects unless main itself registered the path as a clone target.
  cleanupPartialClone(path: string, cloneOwner: string): Promise<void>;
  // Scratch target for a throwaway bare clone (loreResolveRemoteRevision);
  // main owns its location and lifetime, and deletes only paths it minted.
  createScratchCloneDirectory(): Promise<string>;
  deleteScratchClone(path: string): Promise<RepositoryActionResult>;
  // Main reads the address from the loaded repository's store; only sniffed
  // PNG/JPEG/GIF/WebP bytes come back.
  getRevisionDescriptionImage(address: string): Promise<DescriptionImageResult>;

  // Auto-updater methods
  getAppVersion(): Promise<string>;
  getPendingUpdate(): Promise<string | null>;
  checkForUpdates(): Promise<void>;
  downloadUpdate(): Promise<void>;
  installUpdate(): Promise<void>;
  getLicenses(): Promise<string>;
  getNotice(): Promise<string>;
  getMitLicense(): Promise<string>;
  getChangelog(): Promise<ChangelogEntry[]>;
  onUpdateStatus(cb: (status: UpdateStatus) => void): IpcUnsubscribe;

  // Plugin management. Mutations resolve void; the new snapshot arrives via
  // onPluginMgmtChanged. Failures reject like every other invoke.
  pluginMgmtList(): Promise<PluginMgmtListResult>;
  pluginMgmtEnable(pluginId: string): Promise<void>;
  pluginMgmtDisable(pluginId: string): Promise<void>;
  pluginMgmtUninstall(pluginId: string): Promise<void>;
  pluginMgmtInspect(
    args: PluginMgmtInspectArgs
  ): Promise<PluginMgmtInspectResult>;
  pluginMgmtInstall(
    args: PluginMgmtInstallArgs
  ): Promise<PluginMgmtInstallResult>;
  pluginMgmtReadme(pluginId: string): Promise<PluginMgmtReadmeResult>;
  pluginMgmtReveal(pluginId: string): Promise<PluginMgmtRevealResult>;
  onPluginMgmtChanged(
    cb: (plugins: PluginMgmtChangedPayload) => void
  ): IpcUnsubscribe;
  onPluginMgmtInstallProgress(
    cb: (progress: PluginMgmtInstallProgressPayload) => void
  ): IpcUnsubscribe;
  // Dev-folder link takes no arguments: main opens the folder dialog itself, so
  // no path travels from the renderer. "canceled" means the dialog was dismissed.
  pluginMgmtLinkDev(): Promise<PluginMgmtLinkDevResult>;
  pluginMgmtUnlinkDev(pluginId: string): Promise<void>;
  onPluginRendererEntry(
    cb: (payload: PluginRendererEntryPayload) => void
  ): IpcUnsubscribe;
  // Fire-and-forget ack (ipcRenderer.send) that a post-boot renderer entry
  // registered for the given generation.
  pluginRendererEntryRegistered(
    payload: PluginRendererEntryRegisteredPayload
  ): void;

  // Fire-and-forget host-event emit (ipcRenderer.send, no reply). Main
  // validates the type and logs/ignores unknown ones.
  emitHostEvent(type: string, payload: unknown): void;
}

// Native IPC events stay in preload; renderer callbacks receive payloads only.
function subscribe<A extends unknown[]>(
  channel: ipcEvent,
  cb: (...args: A) => void
): IpcUnsubscribe {
  const wrapped = (_event: IpcRendererEvent, ...args: unknown[]) =>
    cb(...(args as A));
  ipcRenderer.on(channel, wrapped);
  return () => {
    ipcRenderer.removeListener(channel, wrapped);
  };
}

// Custom APIs for renderer
const api: Api = {
  // Lore commands
  loreInvoke: (args) => ipcRenderer.invoke(ipcEvent.LORE_INVOKE, args),
  loreCancel: (commandId, reason) =>
    ipcRenderer.send(ipcEvent.LORE_INVOKE_CANCEL, commandId, reason),
  onLoreInvoke: (cb) => subscribe(ipcEvent.LORE_INVOKE, cb),
  onLoreInvokeEnd: (cb) => subscribe(ipcEvent.LORE_INVOKE_END, cb),
  onLoreInFlight: (cb) => subscribe(ipcEvent.LORE_IN_FLIGHT, cb),
  onLoreEvent: (cb) => subscribe(ipcEvent.LORE_EVENT, cb),

  // Global commands
  loadRuntimeSettings: () => ipcRenderer.invoke(ipcEvent.LOAD_RUNTIME_SETTINGS),
  openDirectory: (purpose, defaultPath) =>
    ipcRenderer.invoke(ipcEvent.OPEN_DIRECTORY, purpose, defaultPath),
  openFile: (options?: OpenFileOptions) =>
    ipcRenderer.invoke(ipcEvent.OPEN_FILE, options),
  openViewFile: () => ipcRenderer.invoke(ipcEvent.OPEN_VIEW_FILE),
  getDefaultRepositoryLocation: () =>
    ipcRenderer.invoke(ipcEvent.APP_GET_HOME_DIR),
  checkRepositoryExists: (path) =>
    ipcRenderer.invoke(ipcEvent.CHECK_REPOSITORY_EXISTS, path),
  deleteRepository: (key) =>
    ipcRenderer.invoke(ipcEvent.DELETE_REPOSITORY, key),
  openRepositoryFolder: (key) =>
    ipcRenderer.invoke(ipcEvent.OPEN_REPOSITORY_FOLDER, key),
  confirmRepositoryAdmission: (key, path) =>
    ipcRenderer.invoke(ipcEvent.CONFIRM_REPOSITORY_ADMISSION, key, path),
  cleanupPartialClone: (path, cloneOwner) =>
    ipcRenderer.invoke(ipcEvent.CLEANUP_PARTIAL_CLONE, path, cloneOwner),
  createScratchCloneDirectory: () =>
    ipcRenderer.invoke(ipcEvent.CREATE_SCRATCH_CLONE_DIRECTORY),
  deleteScratchClone: (path) =>
    ipcRenderer.invoke(ipcEvent.DELETE_SCRATCH_CLONE, path),
  getRevisionDescriptionImage: (address) =>
    ipcRenderer.invoke(ipcEvent.REVISION_DESCRIPTION_IMAGE, address),
  onSetProcessMonitorExpanded: (cb) =>
    subscribe(ipcEvent.SET_PROCESS_MONITOR_EXPANDED, cb),
  sendProcessesStateToConsole: (state) => {
    ipcRenderer.send(ipcEvent.UPDATE_PROCESSES_STATE, state);
  },

  // FS commands
  getRepositoryPath: (path) =>
    ipcRenderer.invoke(ipcEvent.GET_REPOSITORY_PATH, path),
  getRepositoryVfsType: () =>
    ipcRenderer.invoke(ipcEvent.GET_REPOSITORY_VFS_TYPE),
  getPathBasename: (path) =>
    ipcRenderer.invoke(ipcEvent.GET_PATH_BASENAME, path),
  normalizeRepositoryPath: (path) =>
    ipcRenderer.invoke(ipcEvent.NORMALIZE_REPOSITORY_PATH, path),
  getRepositoryFs: (level, path, options) =>
    ipcRenderer.invoke(ipcEvent.GET_REPOSITORY_FS, level, path, options),
  loadRepository: (path) => ipcRenderer.invoke(ipcEvent.LOAD_REPOSITORY, path),
  changeRepositoryEndpoint: (root, previous, target) =>
    ipcRenderer.invoke(
      ipcEvent.CHANGE_REPOSITORY_ENDPOINT,
      root,
      previous,
      target
    ),
  unloadRepository: () => ipcRenderer.invoke(ipcEvent.UNLOAD_REPOSITORY),
  loadRepositoryFile: (path, options) =>
    ipcRenderer.invoke(ipcEvent.LOAD_REPOSITORY_FILE, path, options),
  saveRepositoryFile: (path, content, expectedRepositoryPath) =>
    ipcRenderer.invoke(
      ipcEvent.SAVE_REPOSITORY_FILE,
      path,
      content,
      expectedRepositoryPath
    ),
  downloadRepositoryAsset: (path) =>
    ipcRenderer.invoke(ipcEvent.DOWNLOAD_REPOSITORY_ASSET, path),
  showRepositoryItemInFolder: (path) =>
    ipcRenderer.invoke(ipcEvent.SHOW_REPOSITORY_ITEM_IN_FOLDER, path),
  openRepositoryItem: (path) =>
    ipcRenderer.invoke(ipcEvent.OPEN_REPOSITORY_ITEM, path),
  openRepositoryItemWith: (path) =>
    ipcRenderer.invoke(ipcEvent.OPEN_REPOSITORY_ITEM_WITH, path),
  getTmpFilesPath: (path) =>
    ipcRenderer.invoke(ipcEvent.GET_TMP_FILES_PATH, path),
  loadTmpFile: (path) => ipcRenderer.invoke(ipcEvent.LOAD_TEMPORARY_FILE, path),
  loadConflictBackup: (path) =>
    ipcRenderer.invoke(ipcEvent.LOAD_CONFLICT_BACKUP, path),
  copyRepoFileToTemp: (path) =>
    ipcRenderer.invoke(ipcEvent.COPY_REPO_FILE_TO_TEMP, path),
  removeTempFile: (path) => ipcRenderer.invoke(ipcEvent.REMOVE_TEMP_FILE, path),
  onRepositoryFsChange: (cb) => subscribe(ipcEvent.REPOSITORY_FS_CHANGE, cb),
  onRepositoryFsOverflow: (cb) =>
    subscribe(ipcEvent.REPOSITORY_FS_OVERFLOW, cb),
  onRepositoryMetaChange: (cb) =>
    subscribe(ipcEvent.REPOSITORY_META_CHANGE, cb),
  onBranchPushes: (cb) => subscribe(ipcEvent.LORE_BRANCH_PUSHED, cb),
  onRepositoryMetadataMissing: (cb) =>
    subscribe(ipcEvent.REPOSITORY_METADATA_MISSING, cb),
  setRepositoryExcludedPaths: (paths) =>
    ipcRenderer.invoke(ipcEvent.SET_REPOSITORY_EXCLUDED_PATHS, paths),
  addRepositoryToIgnore: (relativePath, isDirectory) =>
    ipcRenderer.invoke(
      ipcEvent.ADD_REPOSITORY_TO_IGNORE,
      relativePath,
      isDirectory
    ),
  getActiveViewRules: () => ipcRenderer.invoke(ipcEvent.GET_ACTIVE_VIEW_RULES),
  openLogs: () => ipcRenderer.invoke(ipcEvent.OPEN_LOGS),

  // DB commands
  loadReduxState: () => ipcRenderer.invoke(ipcEvent.LOAD_REDUX_STATE),
  saveReduxState: (slices) =>
    ipcRenderer.invoke(ipcEvent.SAVE_REDUX_STATE, slices),
  saveReduxStateSync: (slices) =>
    ipcRenderer.sendSync(ipcEvent.SAVE_REDUX_STATE_SYNC, slices),
  adoptReduxStateScope: () =>
    ipcRenderer.sendSync(ipcEvent.ADOPT_REDUX_STATE_SCOPE),
  backupReduxState: () => ipcRenderer.invoke(ipcEvent.BACKUP_REDUX_STATE),
  loadAppSettings: () => ipcRenderer.invoke(ipcEvent.LOAD_APP_SETTINGS),
  saveAppSettings: (appSettings: AppSettings) =>
    ipcRenderer.invoke(ipcEvent.SAVE_APP_SETTINGS, appSettings),

  // Observability
  recordObservability: (payload) =>
    ipcRenderer.send(ipcEvent.OBSERVABILITY_RECORD, payload),
  openObservabilityOperation: (request) =>
    ipcRenderer.invoke(ipcEvent.OBSERVABILITY_OPERATION_OPEN, request),
  getObservabilityCapabilities: () =>
    ipcRenderer.invoke(ipcEvent.OBSERVABILITY_CAPABILITIES),
  getObservabilityConsent: () =>
    ipcRenderer.invoke(ipcEvent.OBSERVABILITY_CONSENT_GET),
  setObservabilityConsent: (choice) =>
    ipcRenderer.invoke(ipcEvent.OBSERVABILITY_CONSENT_SET, choice),

  // Performance settings
  getPerformanceSettings: () =>
    ipcRenderer.invoke(ipcEvent.PERFORMANCE_SETTINGS_GET),
  setPerformanceSettings: (update) =>
    ipcRenderer.invoke(ipcEvent.PERFORMANCE_SETTINGS_SET, update),
  pickPerformanceSharedStorePath: () =>
    ipcRenderer.invoke(ipcEvent.PERFORMANCE_SETTINGS_PICK_SHARED_STORE_PATH),

  // Console commands
  setConsoleHeight: (height) =>
    ipcRenderer.send(ipcEvent.CONSOLE_SET_HEIGHT, height),
  notifyConsoleReady: () => ipcRenderer.send(ipcEvent.CONSOLE_READY),
  onConsoleReplayInProgress: (cb) =>
    subscribe(ipcEvent.CONSOLE_REPLAY_IN_PROGRESS, cb),
  onConsoleReset: (cb) => subscribe(ipcEvent.CONSOLE_RESET, cb),
  getConsoleInset: () => ipcRenderer.invoke(ipcEvent.CONSOLE_GET_INSET),
  onConsoleSetInset: (cb) => subscribe(ipcEvent.CONSOLE_SET_INSET, cb),
  setProcessMonitorExpandedInConsole: (expanded) =>
    ipcRenderer.send(ipcEvent.CONSOLE_SET_PROCESS_MONITOR_EXPANDED, expanded),
  onProcessesStateUpdate: (cb) =>
    subscribe(ipcEvent.CONSOLE_GET_PROCESSES_STATE, cb),

  // Auto-updater
  getAppVersion: () => ipcRenderer.invoke(ipcEvent.APP_GET_VERSION),
  getPendingUpdate: () => ipcRenderer.invoke(ipcEvent.APP_GET_PENDING_UPDATE),
  checkForUpdates: () => ipcRenderer.invoke(ipcEvent.APP_CHECK_FOR_UPDATES),
  downloadUpdate: () => ipcRenderer.invoke(ipcEvent.APP_DOWNLOAD_UPDATE),
  installUpdate: () => ipcRenderer.invoke(ipcEvent.APP_INSTALL_UPDATE),
  getLicenses: () => ipcRenderer.invoke(ipcEvent.APP_GET_LICENSES),
  getNotice: () => ipcRenderer.invoke(ipcEvent.APP_GET_NOTICE),
  getMitLicense: () => ipcRenderer.invoke(ipcEvent.APP_GET_MIT_LICENSE),
  getChangelog: () => ipcRenderer.invoke(ipcEvent.APP_GET_CHANGELOG),
  onUpdateStatus: (cb) => subscribe(ipcEvent.UPDATE_STATUS, cb),

  pluginMgmtList: () => ipcRenderer.invoke(ipcEvent.PLUGIN_MGMT_LIST),
  pluginMgmtEnable: (pluginId) =>
    ipcRenderer.invoke(ipcEvent.PLUGIN_MGMT_ENABLE, pluginId),
  pluginMgmtDisable: (pluginId) =>
    ipcRenderer.invoke(ipcEvent.PLUGIN_MGMT_DISABLE, pluginId),
  pluginMgmtUninstall: (pluginId) =>
    ipcRenderer.invoke(ipcEvent.PLUGIN_MGMT_UNINSTALL, pluginId),
  pluginMgmtInspect: (args) =>
    ipcRenderer.invoke(ipcEvent.PLUGIN_MGMT_INSPECT, args),
  pluginMgmtInstall: (args) =>
    ipcRenderer.invoke(ipcEvent.PLUGIN_MGMT_INSTALL, args),
  pluginMgmtReadme: (pluginId) =>
    ipcRenderer.invoke(ipcEvent.PLUGIN_MGMT_README, pluginId),
  pluginMgmtReveal: (pluginId) =>
    ipcRenderer.invoke(ipcEvent.PLUGIN_MGMT_REVEAL, pluginId),
  onPluginMgmtChanged: (cb) => subscribe(ipcEvent.PLUGIN_MGMT_CHANGED, cb),
  onPluginMgmtInstallProgress: (cb) =>
    subscribe(ipcEvent.PLUGIN_MGMT_INSTALL_PROGRESS, cb),
  pluginMgmtLinkDev: () => ipcRenderer.invoke(ipcEvent.PLUGIN_MGMT_LINK_DEV),
  pluginMgmtUnlinkDev: (pluginId) =>
    ipcRenderer.invoke(ipcEvent.PLUGIN_MGMT_UNLINK_DEV, pluginId),
  onPluginRendererEntry: (cb) => subscribe(ipcEvent.PLUGIN_RENDERER_ENTRY, cb),
  pluginRendererEntryRegistered: (payload) => {
    ipcRenderer.send(ipcEvent.PLUGIN_RENDERER_ENTRY_REGISTERED, payload);
  },

  emitHostEvent: (type, payload) => {
    ipcRenderer.send(ipcEvent.HOST_EVENT_EMIT, { type, payload });
  },
};

// Per-plugin transport port handoff. contextBridge can't bridge
// `event.ports[0]` through a listener argument — the port loses its
// MessagePort prototype, causing `port.addEventListener is not a function`
// in the main world. So we receive the IPC here and forward the port via
// window.postMessage, whose transferList preserves MessagePort identity; the
// renderer middleware listens for window.message tagged `__pluginPortIpc`.
ipcRenderer.on(
  ipcEvent.PLUGIN_PORT,
  (event: IpcRendererEvent, payload: { pluginId: string }) => {
    const ports = event.ports;
    if (!ports || ports.length === 0) return;
    window.postMessage(
      { __pluginPortIpc: true, pluginId: payload.pluginId },
      "*",
      ports as unknown as Transferable[]
    );
  }
);

// Use `contextBridge` APIs to expose Electron APIs to
// renderer only if context isolation is enabled, otherwise
// just add to the DOM global.
const electronBridge = createElectronBridge(
  ipcRenderer,
  webUtils,
  process.platform
);

if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld("electron", electronBridge);
    contextBridge.exposeInMainWorld("api", api);
  } catch (error) {
    console.error(error);
  }
} else {
  // @ts-ignore (define in dts)
  window.electron = electronBridge;
  // @ts-ignore (define in dts)
  window.api = api;
}
