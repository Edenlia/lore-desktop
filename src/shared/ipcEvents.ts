// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

export enum ipcEvent {
  GET_REPOSITORY_PATH = "repository:path",
  GET_REPOSITORY_VFS_TYPE = "repository:vfs-type",
  GET_PATH_BASENAME = "repository:path-basename",
  NORMALIZE_REPOSITORY_PATH = "repository:normalize-path",
  GET_REPOSITORY_FS = "repository:fs",
  LOAD_REPOSITORY_FILE = "repository:file",
  SAVE_REPOSITORY_FILE = "repository:save-file",
  GET_TMP_FILES_PATH = "repository:tmp-files-path",
  LOAD_TEMPORARY_FILE = "repository:tmp-file",
  // Conflict backups: a stable per-repository folder under userData, not the temp root.
  LOAD_CONFLICT_BACKUP = "repository:load-conflict-backup",
  COPY_REPO_FILE_TO_TEMP = "repository:copy-to-temp",
  REMOVE_TEMP_FILE = "repository:remove-temp-file",
  DOWNLOAD_REPOSITORY_ASSET = "repository:download-asset",
  SHOW_REPOSITORY_ITEM_IN_FOLDER = "repository:show-item-in-folder",
  OPEN_REPOSITORY_ITEM = "repository:open-item",
  OPEN_REPOSITORY_ITEM_WITH = "repository:open-item-with",
  REPOSITORY_FS_CHANGE = "repository:change",
  // Sent instead of FS_CHANGE for a burst too large to list path by path,
  // with the absolute folder whose contents need a rescan.
  REPOSITORY_FS_OVERFLOW = "repository:change-overflow",
  REPOSITORY_META_CHANGE = "repository:meta-change",
  // Sent instead of META_CHANGE once neither .lore nor .urc is left.
  REPOSITORY_METADATA_MISSING = "repository:metadata-missing",
  OPEN_LOGS = "repository:logs",
  LOAD_REPOSITORY = "repository:load",
  CHANGE_REPOSITORY_ENDPOINT = "repository:change-endpoint",
  UNLOAD_REPOSITORY = "repository:unload",
  CHECK_REPOSITORY_EXISTS = "repository:check-exists",
  // Open folder and Delete take a repository key, never a path: main resolves
  // it in its known-repositories registry.
  DELETE_REPOSITORY = "repository:delete",
  CLEANUP_PARTIAL_CLONE = "repository:cleanup-partial-clone",
  CREATE_SCRATCH_CLONE_DIRECTORY = "repository:create-scratch-clone-directory",
  // Deletes only a path CREATE_SCRATCH_CLONE_DIRECTORY handed out.
  DELETE_SCRATCH_CLONE = "repository:delete-scratch-clone",
  OPEN_REPOSITORY_FOLDER = "repository:open-folder",
  // Main shows its own confirmation before registering a pre-registry entry.
  CONFIRM_REPOSITORY_ADMISSION = "repository:confirm-admission",
  SET_REPOSITORY_EXCLUDED_PATHS = "repository:set-excluded-paths",
  ADD_REPOSITORY_TO_IGNORE = "repository:add-to-ignore",
  // Takes no arguments: main reads the view of the repository it has loaded.
  GET_ACTIVE_VIEW_RULES = "repository:active-view-rules",

  TABS_LIST = "tabs:list",
  TABS_CREATE = "tabs:create",
  TABS_SWITCH = "tabs:switch",
  TABS_CLOSE = "tabs:close",
  TABS_UPDATE = "tabs:update",

  CONSOLE_SET_HEIGHT = "console:set-height",
  CONSOLE_SET_INSET = "console:set-inset",
  CONSOLE_GET_INSET = "console:get-inset",
  CONSOLE_SET_PROCESS_MONITOR_EXPANDED = "console:set-process-monitor-expanded",
  CONSOLE_GET_PROCESSES_STATE = "console:get-processes-state",
  CONSOLE_REPLAY_IN_PROGRESS = "console:replay-in-progress",
  CONSOLE_RESET = "console:reset",
  CONSOLE_READY = "console:ready",

  SET_PROCESS_MONITOR_EXPANDED = "app:set-process-monitor-expanded",
  UPDATE_PROCESSES_STATE = "app:update-processes-state",

  // Payload is ReduxStateSlices: only the slices that changed since the last save.
  SAVE_REDUX_STATE = "redux:save-state",
  // Same payload, sent with sendSync on beforeunload: an async invoke would
  // not finish before the page goes. Replies with SaveReduxStateSyncResult.
  SAVE_REDUX_STATE_SYNC = "redux:save-state-sync",
  LOAD_REDUX_STATE = "redux:load-state",
  // sendSync, so no save can leave the renderer between main switching the
  // save scope and the renderer applying the slices it returns. Replies with
  // AdoptReduxStateScopeResult.
  ADOPT_REDUX_STATE_SCOPE = "redux:adopt-state-scope",
  BACKUP_REDUX_STATE = "redux:backup-state",
  SAVE_APP_SETTINGS = "app:save-settings",
  LOAD_APP_SETTINGS = "app:load-settings",
  LOAD_RUNTIME_SETTINGS = "app:load-runtime-settings",

  // Renderer -> main, fire-and-forget (ipcRenderer.send): measurements must
  // never hold up the UI. Payload is ObservabilityRecordPayload
  // (src/shared/observability.ts); main validates it, as plugins can send too.
  OBSERVABILITY_RECORD = "observability:record",
  OBSERVABILITY_CAPABILITIES = "observability:capabilities",
  // Request/response: main issues the id so the renderer cannot forge one.
  // Payload is ObservabilityOperationOpenRequest; resolves undefined when refused.
  OBSERVABILITY_OPERATION_OPEN = "observability:operation-open",
  // Consent has its own channels because SAVE_APP_SETTINGS strips the consent
  // keys: only these can record a choice.
  OBSERVABILITY_CONSENT_GET = "observability:consent-get",
  OBSERVABILITY_CONSENT_SET = "observability:consent-set",

  // Performance settings live in main so shared-store paths come only from
  // main's folder picker and service/shared-store SDK toggles stay confined.
  PERFORMANCE_SETTINGS_GET = "performance:settings-get",
  PERFORMANCE_SETTINGS_SET = "performance:settings-set",
  PERFORMANCE_SETTINGS_PICK_SHARED_STORE_PATH = "performance:pick-shared-store-path",

  LORE_INVOKE = "lore:invoke",
  LORE_INVOKE_END = "lore:invoke:end",
  LORE_EVENT = "lore:event",
  LORE_INVOKE_CANCEL = "lore:invoke:cancel",
  LORE_IN_FLIGHT = "lore:in-flight",
  LORE_BRANCH_PUSHED = "lore:branch-pushed",
  // Renderer -> main invoke with only a content address; main reads it from
  // the loaded repository's store and returns sniffed image bytes.
  REVISION_DESCRIPTION_IMAGE = "revision:description-image",

  OPEN_DIRECTORY = "dialog:openDirectory",
  OPEN_FILE = "dialog:openFile",
  // Native file picker + read + rule-split in one round trip, so the picked
  // path never reaches the renderer (unlike OPEN_FILE).
  OPEN_VIEW_FILE = "dialog:openViewFile",

  APP_GET_HOME_DIR = "app:get-home-dir",
  APP_GET_VERSION = "app:get-version",
  APP_GET_PENDING_UPDATE = "app:get-pending-update",
  APP_CHECK_FOR_UPDATES = "app:check-for-updates",
  APP_DOWNLOAD_UPDATE = "app:download-update",
  APP_INSTALL_UPDATE = "app:install-update",
  APP_GET_LICENSES = "app:get-licenses",
  APP_GET_NOTICE = "app:get-notice",
  APP_GET_MIT_LICENSE = "app:get-mit-license",
  APP_GET_CHANGELOG = "app:get-changelog",
  UPDATE_STATUS = "app:update-status",

  // Plugin management (install/enable/disable/uninstall). Renderer -> main
  // invoke, except PLUGIN_MGMT_CHANGED which is a main -> renderer broadcast
  // of the full PluginRecord snapshot after any change.
  PLUGIN_MGMT_LIST = "plugin-mgmt:list",
  PLUGIN_MGMT_ENABLE = "plugin-mgmt:enable",
  PLUGIN_MGMT_DISABLE = "plugin-mgmt:disable",
  PLUGIN_MGMT_UNINSTALL = "plugin-mgmt:uninstall",
  PLUGIN_MGMT_INSTALL = "plugin-mgmt:install",
  PLUGIN_MGMT_INSPECT = "plugin-mgmt:inspect",
  PLUGIN_MGMT_README = "plugin-mgmt:readme",
  PLUGIN_MGMT_CHANGED = "plugin-mgmt:changed",
  // Main -> renderer broadcast at each phase of an install, keyed by the
  // caller's installId. Payload is PluginMgmtInstallProgressPayload.
  PLUGIN_MGMT_INSTALL_PROGRESS = "plugin-mgmt:install-progress",
  // Renderer -> main invoke with a pluginId; main resolves the folder from its
  // registry row and opens it in the OS file browser. No path travels from
  // the renderer.
  PLUGIN_MGMT_REVEAL = "plugin-mgmt:reveal",
  // Renderer -> main invoke, no arguments. Main opens its own folder dialog
  // (dialog.showOpenDialog), so no path travels from the renderer. Resolves
  // PluginMgmtLinkDevResult, or { status: "canceled" } if dismissed.
  PLUGIN_MGMT_LINK_DEV = "plugin-mgmt:link-dev",
  // Renderer -> main invoke with pluginId. Removes a source: "dev"
  // registration; leaves folder on disk alone. Resolves void; new snapshot
  // arrives on PLUGIN_MGMT_CHANGED.
  PLUGIN_MGMT_UNLINK_DEV = "plugin-mgmt:unlink-dev",

  // Plugin bridge IPC (main/renderer). Each envelope carries pluginId so the
  // main-side handlers enforce identity via the manager's live manifest table.

  // --- Plugin IPC: renderer -> main (invoke) ---
  PLUGIN_EVENT_SUBSCRIBE = "plugin:events.subscribe",
  PLUGIN_EVENT_UNSUBSCRIBE = "plugin:events.unsubscribe",
  PLUGIN_LOG = "plugin:log",
  PLUGIN_BRIDGE_DISPOSE = "plugin:bridge-dispose",

  // Renderer -> main: a plugin page entered a route. Emits an
  // onPage:<pluginId>/<pageId> activation event so matching plugins
  // lazy-activate, the same way onCommand: does.
  PLUGIN_ON_PAGE = "plugin:onPage",
  // Renderer -> main startup snapshot. Manifest-time contributions and
  // PLUGIN_ACTIVATED broadcasts fire during initPluginManager, before the
  // renderer mounts — and Electron drops messages to unregistered listeners
  // rather than queueing them. So the renderer pulls the current snapshot of
  // contributions + active plugins on mount to hydrate its store and bridge.
  PLUGIN_GET_INITIAL_STATE = "plugin:get-initial-state",
  // Renderer -> main: request a per-plugin transport port, fired on
  // PLUGIN_ACTIVATED arrival so port creation is on-demand once the renderer
  // is loaded — avoiding the race where main dispatches PLUGIN_PORT before
  // the preload listener exists. Idempotent: an existing slot is recycled
  // (old port1 closed, fresh MessageChannelMain pair dispatched).
  PLUGIN_REQUEST_PORT = "plugin:request-port",

  // Renderer -> main: acknowledges that the renderer has fully processed a
  // PLUGIN_ACTIVATED broadcast (gate built + bridge registered). Main holds
  // store invokes for the plugin until this ack arrives — see mainStoreClient.
  PLUGIN_ACTIVATED_ACK = "plugin:activated:ack",

  // Renderer -> main, fire-and-forget (ipcRenderer.send): emitted by the
  // renderer entry loader when a plugin's renderer bundle fails to import,
  // fails the brand check, or throws in register(). Main stores the message
  // on the plugin record and broadcasts PLUGIN_MGMT_CHANGED. Payload is
  // PluginRendererErrorPayload (src/shared/plugins/pluginManagementIpc.ts).
  PLUGIN_RENDERER_ERROR = "plugin:renderer-error",
  // Renderer -> main, fire-and-forget (ipcRenderer.send); sent by the renderer
  // entry loader once a post-boot register() succeeded for a given generation.
  // Main re-arms rendererLive so "Restart to apply" clears without a restart;
  // stale generations are dropped. Payload is PluginRendererEntryRegisteredPayload
  // (src/shared/plugins/pluginManagementIpc.ts).
  PLUGIN_RENDERER_ENTRY_REGISTERED = "plugin:renderer-entry-registered",

  // --- Plugin IPC: main -> renderer (broadcast) ---
  PLUGIN_EVENT_BROADCAST = "plugin:event",
  PLUGIN_ACTIVATED = "plugin:activated",
  PLUGIN_DEACTIVATED = "plugin:deactivated",
  // Main -> renderer broadcast after a plugin declaring manifest.renderer is
  // (re)loaded or torn down post-boot (link, reload, install, replace, enable,
  // disable, unlink); tells the renderer runtime to load / unload / reload that
  // plugin's renderer bundle under a per-plugin generation used as the import
  // cache-buster. Boot-time loads do not use it. Payload is
  // PluginRendererEntryPayload.
  PLUGIN_RENDERER_ENTRY = "plugin:renderer-entry",

  // Main -> renderer: early access announcement broadcast BEFORE the
  // backend's activate() runs. Carries { pluginId, access } so the
  // renderer can build the plugin's store gate and ack readiness while
  // the load is still in flight — breaking the circular wait where
  // activate() awaits data.get() which awaits the renderer ack which
  // awaits PLUGIN_ACTIVATED which awaits activate().
  PLUGIN_ACCESS_ANNOUNCE = "plugin:access-announce",

  // Main -> renderer: per-plugin transport port handoff, dispatched once per
  // activation AFTER PLUGIN_ACTIVATED (transferable port in the third arg of
  // webContents.postMessage; payload { pluginId }, port on event.ports[0]).
  // FIFO IPC delivery guarantees the bridge exists by the time this arrives.
  // Port-creation failure skips the dispatch, so the renderer's 5s timeout
  // falls back to the shared PLUGIN_EVENT_BROADCAST channel.
  PLUGIN_PORT = "plugin:port",

  // Streaming host-command frames. Main sends HOST_COMMAND_STREAM_INVOKE to
  // start a streaming renderer-domain command; the renderer emits
  // call-next / call-error / call-complete frames on HOST_COMMAND_STREAM_FRAME;
  // main sends HOST_COMMAND_STREAM_CANCEL to abort mid-stream.
  HOST_COMMAND_STREAM_INVOKE = "host-command:stream-invoke",
  HOST_COMMAND_STREAM_FRAME = "host-command:stream-frame",
  HOST_COMMAND_STREAM_CANCEL = "host-command:stream-cancel",
  // Fire-and-forget renderer -> main host-event emit (ipcRenderer.send).
  // Main validates type membership and fans out via HostEventForwarder.emit.
  HOST_EVENT_EMIT = "host-event:emit",

  // Main-side bridge.data transport (channel names predate the data
  // facade). mainStoreClient sends
  // PLUGIN_STORE_INVOKE { id, op, pluginId, ... } for get/subscribe/
  // unsubscribe/dispatch; the renderer handler reads the label registry or
  // action gate and replies on PLUGIN_STORE_REPLY { id, value | error }.
  // PLUGIN_STORE_EMIT is a renderer→main push for active subscriptions:
  // { subscriptionId, value }.
  // PLUGIN_STORE_RENDERER_READY is a renderer→main signal sent once the
  // renderer's PLUGIN_STORE_INVOKE listener is installed. Eager main-side
  // plugin activation runs before the renderer attaches listeners, so the
  // initial subscribe sends are dropped by Electron; on this signal the
  // client re-drives all outstanding subscriptions.
  PLUGIN_STORE_INVOKE = "plugin:store-invoke",
  PLUGIN_STORE_REPLY = "plugin:store-reply",
  PLUGIN_STORE_EMIT = "plugin:store-emit",
  PLUGIN_STORE_RENDERER_READY = "plugin:store-renderer-ready",

  // Plugin channel: bridge.functions calls/replies and events.invoke
  // occurrences ride PluginChannelEnvelope (src/shared/pluginChannel.ts),
  // routed by pluginId. Main is the reflector; no replay or queueing.
  PLUGIN_MESSAGE_TO_MAIN = "plugin:message-to-main",
  PLUGIN_MESSAGE_TO_RENDERER = "plugin:message-to-renderer",
}

// Renderer -> main invoke channels owned by rendererBridgeServer, so it can
// iterate to remove handlers on shutdown. Excludes PLUGIN_GET_INITIAL_STATE,
// which pluginManager owns and tears down separately.
export const PLUGIN_BRIDGE_INVOKE_CHANNELS: readonly ipcEvent[] = [
  ipcEvent.PLUGIN_EVENT_SUBSCRIBE,
  ipcEvent.PLUGIN_EVENT_UNSUBSCRIBE,
  ipcEvent.PLUGIN_LOG,
  ipcEvent.PLUGIN_BRIDGE_DISPOSE,
  ipcEvent.PLUGIN_ON_PAGE,
  // PLUGIN_REQUEST_PORT is intentionally excluded — that handler is owned
  // by pluginManager (init.ts), not rendererBridgeServer, and is removed
  // by shutdownPlugins via its own removeHandler call. Same pattern as
  // PLUGIN_GET_INITIAL_STATE.
];
