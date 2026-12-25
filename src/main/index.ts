// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Bump libuv's async worker pool from its 4-thread default so koffi's async
// FFI dispatch (used by @lore-vcs/sdk) can run more LORE calls concurrently.
// Must be set before any module initializes libuv's pool, hence the top of
// the file.
import { spawn, spawnSync } from "child_process";
import { existsSync, promises as fsPromises } from "fs";
import { parseArgs } from "node:util";
import path from "path";

import { electronApp, is, optimizer } from "@electron-toolkit/utils";
import config from "@shared/config";
import { ipcEvent } from "@shared/ipcEvents";
import { REPOSITORY_CHECK_INCONCLUSIVE_ERROR } from "@shared/loreErrors";
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  shell,
  WebContentsView,
} from "electron";
import log from "electron-log";
import { debounce, throttle } from "radash";

import {
  applyAppIdentity,
  applySpawnedSessionData,
  cleanupStaleInstanceCaches,
} from "./appIdentity";
import { checkForUpdates, initAutoUpdater } from "./autoUpdater/autoUpdater";
import {
  initAutoUpdaterIPC,
  shutdownAutoUpdaterIPC,
} from "./autoUpdater/autoUpdaterIPC";
import { applyConsoleExpansion } from "./console/consoleExpansion";
import {
  createConsoleViewHost,
  ensureConsoleViewIfExpanded,
} from "./console/consoleViewHost";
import {
  addRecentProject,
  cleanupStaleInstances,
  clearRecentProjects,
  findInstancePidForRepo,
  initDbIPC,
  loadAppSettings,
  loadRecentProjects,
  registerOpenInstance,
  removeRecentProject,
  removeRecentProjectIfUnchanged,
  saveAppSettings,
  deferReduxStateScope,
  setReduxStateScope,
  setupDatabase,
  shutdownDbIPC,
  unregisterOpenInstance,
} from "./database/database";
import { deletePartialCloneTarget, scopedCloneOwner } from "./fs/cloneTargets";
import { confirmInstanceDelete } from "./fs/confirmInstanceDelete";
import { confirmInstanceMove } from "./fs/confirmInstanceMove";
import { confirmRepositoryAdmission } from "./fs/confirmRepositoryAdmission";
import { confirmRepositoryDelete } from "./fs/confirmRepositoryDelete";
import { countUncommittedChanges } from "./fs/countUncommittedChanges";
import { initDefaultRepositoryLocationIPC } from "./fs/defaultRepositoryLocation";
import { deleteRepository } from "./fs/deleteRepository";
import { initFsIPC, shutdownFsIPC, startDeferredWatcher } from "./fs/fs";
import { isLoreRepository } from "./fs/isLoreRepository";
import { loadRepository } from "./fs/loadRepository";
import { prepareMovedRepository } from "./fs/migrateMovedRepository";
import { openDirectoryForPurpose } from "./fs/openDirectoryDialog";
import { openRepositoryFolder } from "./fs/openRepositoryFolder";
import { handleOpenViewFile } from "./fs/openViewFileDialog";
import { removeRepositoryRecords } from "./fs/removeRepositoryRecords";
import {
  clearLoadedVfsTypeRead,
  loadedVfsType,
  refreshLoadedVfsTypeRead,
  closeVfsTypeReadsWithin,
} from "./fs/repositoryVfsType";
import {
  createScratchCloneDirectory,
  deleteScratchClone,
} from "./fs/scratchCloneDirectory";
import {
  createInstanceLifecycleCallbacks,
  SourceSwitchedError,
} from "./instanceLifecycle";
import { QUIT_CLOSE_CAP_MS } from "./lore/branchPushSubscription";
import {
  initDescriptionImageIPC,
  shutdownDescriptionImageIPC,
} from "./lore/descriptionImage";
import {
  beginHandleShutdown,
  drainHandleClosesWithin,
  initLoreIPC,
  shutdownLoreIPC,
} from "./lore/lore";
import { createLoreBranchPushSubscription } from "./lore/loreBranchPushes";
import { shutdownLoreWorker } from "./lore/loreWorkerManager";
import { buildApplicationMenu } from "./menu";
import { startObservability } from "./observability/bootstrap";
import { createGrantConfirmer } from "./observability/confirmGrant";
import { setWindowKind } from "./observability/windowKinds";
import { initPerformanceSettingsIPC } from "./performanceSettingsIPC";
import { handleOpenFile } from "./plugins/install/openFileDialog";
import {
  initPluginManagementIPC,
  shutdownPluginManagementIPC,
} from "./plugins/pluginManagementIPC";
import {
  getMainPluginRuntime,
  getPluginResolvedPath,
  initPluginManager,
  shutdownPlugins,
} from "./plugins/pluginManager";
import {
  initPluginProtocol,
  registerPluginProtocolScheme,
} from "./plugins/pluginProtocol";
import {
  initProtocolHandlers,
  registerLoreFileScheme,
} from "./protocol/protocol";
import { rendererWebPreferences } from "./rendererWebPreferences";
import { changeEndpoint } from "./repositoryEndpoint";
import {
  admitCommandLineRepository,
  createRepositoryOpenHandlers,
} from "./repositoryOpenOrigins";
import {
  IGNORED_TOKEN_ARGUMENT_WARNING,
  takeTokenFromEnvironment,
} from "./runtimeToken";
import { setupShutDown } from "./shutdown";
import { callAsync } from "./utils/callAsync";
import { childProcessEnv } from "./utils/childProcessEnv";
import { displayPath } from "./utils/displayPath";
import {
  recordCommandEvents,
  trackCommandEnd,
  trackCommandStart,
} from "./utils/inProgressCommands";
import { configureMainLog } from "./utils/logTransport";
import {
  normalizeRepositoryPath,
  normalizeRepositoryPathAsync,
} from "./utils/normalizeRepositoryPath";
import { openExternalLinks } from "./utils/openExternalLinks";
import { reloadOnRendererCrash } from "./utils/reloadOnRendererCrash";
import { hasRepositoryMarker } from "./utils/repositoryMarker";
import { checkRepositoryRoot } from "./utils/repositoryRoot";
import { resolveInsideDirectory } from "./utils/resolveInsideDirectory";
import {
  LOG_SCRUB_MARKER,
  scrubLegacyLogCredentials,
} from "./utils/scrubLegacyLogCredentials";
import icon from "../../resources/icon.png?asset";

import type { ObservabilityHooks } from "./observability/bootstrap";
import type { AppSettings, RuntimeSettings } from "@shared/appSettings";
import type { WebContents } from "electron";
import type { ParseArgsConfig } from "node:util";

process.env.UV_THREADPOOL_SIZE = process.env.UV_THREADPOOL_SIZE ?? "16";

const RESIZE_WINDOW_DEBOUNCE = 300;
const CONSOLE_HEIGHT_MINIMIZED = config.consoleHeightMinimized;
// One frame at ~60fps. The renderer already coalesces pointermove events to
// one send per animation frame; this throttle additionally guards against
// out-of-order close-event broadcasts while keeping the resize at frame rate.
const CONSOLE_SET_HEIGHT_THROTTLE_TIME = 16;

// This is needed to avoid multiple ready-to-show events bubbling up from
// WebContentsViews
let browserWindowShown = false;
let repositoryPath = "";
let isValidRepositoryPath = false;
// The startup repository check (a markerless, virtualized repository asks the
// SDK and can take 600+ ms) races the page's own GET_REPOSITORY_PATH query,
// which otherwise reads isValidRepositoryPath before the check lands and
// sends the page to the repositories list for good — it does not ask again.
let repositoryPathReady: Promise<unknown> = Promise.resolve();
let mainWindow: BrowserWindow;
const branchPushes = createLoreBranchPushSubscription((batch) => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send(ipcEvent.LORE_BRANCH_PUSHED, batch);
});
let consoleView: WebContentsView | undefined;
let consoleHeight = CONSOLE_HEIGHT_MINIMIZED;
let consoleExpanded = false;
// Undefined until the app is ready; a quit before then has nothing to flush.
let observabilityHooks: ObservabilityHooks | undefined;

// Memoized broadcasting-views array for the lore event hot path. getBroadcasting-
// Views() is called per streamed event, so we cache the array and only rebuild it
// when consoleExpanded flips — avoiding a fresh 1–2 element allocation per event.
let broadcastingViewsCache: WebContents[] = [];
let broadcastingViewsCacheExpanded: boolean | null = null;
function getBroadcastingViews(): WebContents[] {
  if (broadcastingViewsCacheExpanded !== consoleExpanded) {
    broadcastingViewsCache = consoleExpanded
      ? [mainWindow.webContents, consoleTarget()]
      : [mainWindow.webContents];
    broadcastingViewsCacheExpanded = consoleExpanded;
  }
  return broadcastingViewsCache;
}
log.initialize();
configureMainLog(log);

// Register custom protocol scheme BEFORE app.ready
registerLoreFileScheme();
registerPluginProtocolScheme();

// --- Parse CLI arguments early (needed for single instance lock) ---

let parsedArgs: {
  values: RuntimeSettings;
  positionals: [string];
};
let repositoryPathFromArgs = "";
try {
  const options: ParseArgsConfig = {
    args: app.isPackaged ? process.argv.slice(1) : process.argv.slice(2),
    options: {
      // Still declared so its value is consumed rather than parsed as the
      // repository path; never used (see runtimeToken.ts).
      token: {
        type: "string",
        short: "t",
      },
      "plugin-dev-path": {
        type: "string",
        multiple: true,
      },
    },
    strict: false,
    allowPositionals: true,
  };
  const rawArgs = parseArgs(options);
  // parseArgs exposes kebab-case keys verbatim (`plugin-dev-path`).
  // Normalize into RuntimeSettings so downstream code reads camelCase.
  parsedArgs = {
    positionals: (rawArgs.positionals ?? []) as [string],
    values: {
      token: takeTokenFromEnvironment(),
      pluginDevPath: Array.isArray(rawArgs.values["plugin-dev-path"])
        ? (rawArgs.values["plugin-dev-path"] as string[])
        : undefined,
    },
  };

  if (rawArgs.values.token !== undefined) {
    log.warn(IGNORED_TOKEN_ARGUMENT_WARNING);
  }

  repositoryPathFromArgs = parsedArgs.positionals[0]
    ? normalizeRepositoryPath(parsedArgs.positionals[0])
    : "";
} catch (e) {
  log.error(e);
  parsedArgs = {
    values: { token: takeTokenFromEnvironment() } as RuntimeSettings,
    positionals: [""],
  };
}

// --- Single instance lock ---
// Spawned instances (from "Open Recent") skip lock acquisition so they
// can run independently alongside the coordinator.
if (!process.env.LORE_SPAWNED) {
  const gotTheLock = app.requestSingleInstanceLock({
    repoPath: repositoryPathFromArgs,
  });

  if (!gotTheLock) {
    // Data already delivered to the primary instance via second-instance event
    app.quit();
  }
}

const instanceSessionDataDir = applySpawnedSessionData();

// handleOpenRepo awaits an SDK check for a markerless repository; two quick
// opens could otherwise both see !repositoryPath as true and both load.
// Queued so each waits for the last; chained through catch so one failure
// doesn't jam the rest.
let openRepoQueue: Promise<void> = Promise.resolve();
function queueOpenTask(task: () => Promise<void>): Promise<void> {
  const next = openRepoQueue.then(task, task);
  // setRepositoryPathAndInitFS can now throw on an inconclusive SDK check;
  // nobody downstream of openFromMenuDialog/openFromSecondInstance awaits
  // this, so an uncaught rejection here would be unhandled.
  const settled = next.catch(() => {});
  openRepoQueue = settled;
  return settled;
}

function showOpenErrorDialog(options: Electron.MessageBoxOptions): void {
  // The picker is closed by the time the check ends, so the window may be gone
  // (macOS keeps running after the last one closes).
  const focused = BrowserWindow.getFocusedWindow();
  const parent =
    focused && !focused.isDestroyed()
      ? focused
      : mainWindow && !mainWindow.isDestroyed()
        ? mainWindow
        : null;
  void (parent
    ? dialog.showMessageBox(parent, options)
    : dialog.showMessageBox(options));
}

const repositoryOpen = createRepositoryOpenHandlers(
  handleOpenRepo,
  isLoreRepository,
  (rawPath) =>
    showOpenErrorDialog({
      type: "error",
      buttons: ["OK"],
      title: "Not a Lore Repository",
      message: `${displayPath(rawPath)} is not a Lore repository.`,
      detail: "Choose a folder that contains a Lore repository.",
    }),
  (rawPath) =>
    showOpenErrorDialog({
      type: "warning",
      buttons: ["OK"],
      title: "Could Not Verify Repository",
      message: `Could not verify that ${displayPath(rawPath)} is a Lore repository.`,
      detail:
        "The check failed or timed out. Choose the folder again from the Open menu to retry.",
    }),
  queueOpenTask
);

app.on("second-instance", (_event, _argv, _wd, additionalData) => {
  const data = additionalData as { repoPath: string };
  repositoryOpen.openFromSecondInstance(data.repoPath);
});

// --- Window creation ---

function createWindow(settings: AppSettings = {}): BrowserWindow {
  // Create the browser window.
  // Recreating the window invalidates the cached webContents reference.
  broadcastingViewsCacheExpanded = null;
  mainWindow = new BrowserWindow({
    width: settings.width || 1280,
    height: settings.height || 800,
    minWidth: 800,
    minHeight: 500,
    show: false,
    autoHideMenuBar: true,
    ...(process.platform === "linux" ? { icon } : {}),
    webPreferences: rendererWebPreferences(__dirname, app.isPackaged),
  });
  setWindowKind(mainWindow, "main");

  mainWindow.on("ready-to-show", () => {
    if (!browserWindowShown) {
      log.info("Main window ready to show.");
      if (settings.isMaximized) {
        mainWindow?.maximize();
      }
      mainWindow?.show();
      browserWindowShown = true;
      // A window recreated on activate shows again; the recorder keeps only
      // the first mark, so startup is measured to the first window.
      observabilityHooks?.markWindowShown();
    }
  });

  mainWindow.on("maximize", debouncedStoreSettings);
  mainWindow.on("unmaximize", debouncedStoreSettings);

  mainWindow.webContents.on("did-finish-load", () => {
    mainWindow.webContents.send(ipcEvent.CONSOLE_SET_INSET, consoleHeight);
  });

  mainWindow.on("resize", () => {
    layout();
    debouncedStoreSettings();
  });

  openExternalLinks(mainWindow.webContents);
  reloadOnRendererCrash(mainWindow.webContents, "Main window");

  // HMR for renderer base on electron-vite cli.
  // Load the remote URL for development or the local html file for production.
  if (is.dev && process.env["ELECTRON_RENDERER_URL"]) {
    // Dev: load the layout entry point on Vite dev server
    mainWindow.loadURL(`${process.env["ELECTRON_RENDERER_URL"]}/index.html`);
  } else {
    // Prod: load the built index.html from dist
    mainWindow.loadFile(path.join(__dirname, "../renderer/index.html"));
  }

  if (is.dev) {
    mainWindow.webContents.openDevTools({ mode: "detach" });
  }

  return mainWindow;
}

function buildConsoleView(): WebContentsView {
  // Recreating the console view invalidates the cached webContents reference.
  broadcastingViewsCacheExpanded = null;
  const view = new WebContentsView({
    webPreferences: rendererWebPreferences(__dirname, app.isPackaged),
  });
  consoleView = view;

  if (is.dev && process.env["ELECTRON_RENDERER_URL"]) {
    view.webContents.loadURL(
      `${process.env["ELECTRON_RENDERER_URL"]}/console.html`
    );
  } else {
    view.webContents.loadFile(path.join(__dirname, "../renderer/console.html"));
  }

  openExternalLinks(view.webContents);
  reloadOnRendererCrash(view.webContents, "Console view");
  observabilityHooks?.watchRendererView(view.webContents, "console");
  view.webContents.on(
    "did-start-navigation",
    (_event, _url, _isInPlace, isMainFrame) => {
      if (isMainFrame) consoleHost.markNotReady();
    }
  );

  mainWindow.contentView.addChildView(view);
  layout();

  if (is.dev) {
    view.webContents.openDevTools({ mode: "detach" });
  }

  log.info("Console view created and attached");

  return view;
}

const consoleHost = createConsoleViewHost(() => buildConsoleView().webContents);

function consoleTarget(): WebContents {
  return consoleHost.target as unknown as WebContents;
}

function layout() {
  const [cw, ch] = mainWindow.getContentSize();
  mainWindow.webContents.send(ipcEvent.CONSOLE_SET_INSET, consoleHeight);
  if (!consoleView) return;
  const expanded = consoleHeight > CONSOLE_HEIGHT_MINIMIZED;
  const y = Math.max(0, ch - consoleHeight) + CONSOLE_HEIGHT_MINIMIZED;
  consoleView.setVisible(expanded);
  consoleView.setBounds({
    x: 0,
    y,
    width: cw,
    height: expanded ? consoleHeight - CONSOLE_HEIGHT_MINIMIZED : 0,
  });
}

function storeSettings() {
  const isMaximized = mainWindow.isMaximized();
  // getNormalBounds() returns the size before maximize/minimize/fullscreen,
  // so we always persist the un-maximized size as the restore target.
  const { width, height } = mainWindow.getNormalBounds();

  void saveAppSettings({
    width,
    height,
    isMaximized,
  });
}

const debouncedStoreSettings = debounce(
  { delay: RESIZE_WINDOW_DEBOUNCE },
  () => {
    log.debug("Persisting App settings...");
    void storeSettings();
  }
);

async function askToAddRepository(shownPath: string): Promise<boolean> {
  const { response } = await dialog.showMessageBox(mainWindow, {
    type: "question",
    buttons: ["Add Repository", "Cancel"],
    defaultId: 0,
    cancelId: 1,
    title: "Add Repository",
    message: `Add ${shownPath} to Lore Desktop's known repositories?`,
    detail:
      "Lore Desktop only opens or deletes folders it knows are repositories. Add this one only if you recognise it.",
  });
  return response === 0;
}

// A virtualized repository's marker lives outside the workspace, so this
// falls back to the shared marker-or-SDK check (repositoryRoot.ts) — otherwise
// it could be admitted but never opened. Reuses confirmUnknown's cached "yes"
// when LOAD_REPOSITORY just confirmed this path, instead of asking twice.
async function setRepositoryPathAndInitFS(
  newPath: string,
  signal?: AbortSignal,
  isCanonical = false,
  isStillCurrent?: () => boolean
): Promise<boolean> {
  if (!newPath) return false;
  const outcome = await checkRepositoryRoot(newPath, isLoreRepository);
  // The check can outlive the caller's deadline; activate nothing then.
  signal?.throwIfAborted();
  // Thrown, not returned false — see confirmUnknown (loadRepository.ts) for why.
  if (outcome === "inconclusive") {
    throw new Error(`${REPOSITORY_CHECK_INCONCLUSIVE_ERROR}: ${newPath}`);
  }
  const isValidRepositoryPath = outcome === "repository";
  // Only a validated target is skipped on a switch; failures must surface.
  if (isStillCurrent && !isStillCurrent()) {
    if (isValidRepositoryPath) throw new SourceSwitchedError();
    return false;
  }
  if (repositoryPath === newPath) {
    log.info("[FS] Path unchanged. No re-initialization needed.");
  } else if (isValidRepositoryPath) {
    shutdownFsIPC();
    repositoryPath = newPath;
    deferReduxStateScope(newPath);
    if (repositoryPath) {
      try {
        initFsIPC(
          ipcMain,
          repositoryPath,
          () => [mainWindow.webContents],
          isCanonical
        );
      } catch (error) {
        // No yield since the guard above, so the active repository is ours to
        // roll back; otherwise reopening this path skips initialization.
        unloadRepository();
        unregisterOpenInstance(process.pid);
        throw error;
      }
    }
  } else {
    clearLoadedVfsTypeRead();
  }
  // Here rather than in LOAD_REPOSITORY: command-line startup and opening into
  // an empty instance activate a repository without the renderer asking.
  if (isValidRepositoryPath) {
    refreshLoadedVfsTypeRead(newPath);
    branchPushes.open(repositoryPath);
    observabilityHooks?.onRepositoryLoaded(newPath);
  }
  return isValidRepositoryPath;
}

function unloadRepository(): void {
  shutdownFsIPC();
  void branchPushes.close();
  if (repositoryPath) observabilityHooks?.onRepositoryUnloaded(repositoryPath);
  repositoryPath = "";
  isValidRepositoryPath = false;
  clearLoadedVfsTypeRead();
  setReduxStateScope("");
}

// Enable GPU acceleration for smoother scrolling and compositing
app.commandLine.appendSwitch("enable-gpu-rasterization");
app.commandLine.appendSwitch("enable-zero-copy");
app.commandLine.appendSwitch("ignore-gpu-blocklist");

// In dev, expose the Chrome DevTools Protocol so external tools (VS Code
// debugger, Playwright, chrome://inspect) can attach to the renderer.
// Honors REMOTE_DEBUGGING_PORT if set; otherwise defaults to 9222.
if (is.dev) {
  app.commandLine.appendSwitch(
    "remote-debugging-port",
    process.env.REMOTE_DEBUGGING_PORT ?? "9222"
  );
}

// --- Recent projects & instance management ---

// Lifecycle callbacks pass probe: false: existsSync on a stale entry from an
// unavailable share would block the main thread past the lifecycle deadline.
function rebuildMenuWithRecentProjects(probe = true) {
  const projects = probe
    ? loadRecentProjects().filter((p) => {
        if (existsSync(p.path)) return true;
        removeRecentProject(p.path);
        return false;
      })
    : loadRecentProjects();

  buildApplicationMenu(projects, {
    onOpen: async () => {
      const window = BrowserWindow.getFocusedWindow() ?? mainWindow;
      // Without a defaultPath, Electron 43+ opens in Downloads rather than
      // the folder the OS last showed, so start next to the latest project.
      const latestProject = projects[0]?.path;
      const result = await dialog.showOpenDialog(window, {
        title: "Open Folder",
        properties: ["openDirectory"],
        buttonLabel: "Open Folder",
        ...(latestProject ? { defaultPath: path.dirname(latestProject) } : {}),
      });
      if (!result.canceled && result.filePaths.length > 0) {
        void repositoryOpen.openFromMenuDialog(result.filePaths[0]);
      }
    },
    onOpenRecent: repositoryOpen.openRecent,
    onClearRecent: () => {
      clearRecentProjects();
      rebuildMenuWithRecentProjects();
    },
  });
}

async function refreshRecentProjectsWithoutBlocking() {
  rebuildMenuWithRecentProjects(false);
  let pruned = false;
  for (const project of loadRecentProjects()) {
    try {
      await fsPromises.access(project.path);
    } catch {
      removeRecentProjectIfUnchanged(project.path, project.openedAt);
      pruned = true;
    }
  }
  if (pruned) rebuildMenuWithRecentProjects(false);
}

function openProjectInNewInstance(repoPath: string) {
  const repoArgs = repoPath ? [repoPath] : [];
  // In dev mode, process.argv[1] is the main script path that Electron needs
  const scriptArgs = app.isPackaged ? [] : [process.argv[1]];
  const args = [...scriptArgs, ...repoArgs];

  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: "ignore",
    env: childProcessEnv(process.env, { LORE_SPAWNED: "1" }),
  });
  child.unref();
}

function recordRecentProject(projectPath: string) {
  addRecentProject(projectPath, path.basename(projectPath));
  rebuildMenuWithRecentProjects();
}

function focusMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
}

function activateInstanceByPid(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }

  if (process.platform === "darwin") {
    try {
      spawnSync("osascript", [
        "-e",
        `tell application "System Events" to set frontmost of first process whose unix id is ${pid} to true`,
      ]);
      return true;
    } catch {
      return false;
    }
  }

  log.warn(
    `Cannot activate instance PID ${pid} on ${process.platform} — falling back to new instance`
  );
  return false;
}

async function loadRepoInCurrentInstance(repoPath: string) {
  isValidRepositoryPath = await setRepositoryPathAndInitFS(repoPath);
  if (!isValidRepositoryPath) return;

  recordRecentProject(repoPath);
  registerOpenInstance(process.pid, repoPath);

  // Reload renderer — LoginPage will pick up the repo from getRepositoryPath()
  if (is.dev && process.env["ELECTRON_RENDERER_URL"]) {
    mainWindow.loadURL(`${process.env["ELECTRON_RENDERER_URL"]}/index.html`);
  } else {
    mainWindow.loadFile(path.join(__dirname, "../renderer/index.html"));
  }
}

async function handleOpenRepo(rawRepoPath: string) {
  if (!rawRepoPath) {
    openProjectInNewInstance("");
    return;
  }

  // Canonicalise once at the funnel so every downstream consumer (state slice
  // key, recent_projects table, single-instance lookup) sees the same string
  // regardless of how the user opened the repo (dialog, recent, drag-drop,
  // CLI). Prevents duplicate entries that differ only by trailing slash,
  // separator style, symlink resolution, or letter case on case-insensitive
  // filesystems.
  const repoPath = normalizeRepositoryPath(rawRepoPath);

  // Same repo as current instance
  if (repoPath === repositoryPath) {
    focusMainWindow();
    return;
  }

  // Another instance already has it open
  const existingPid = findInstancePidForRepo(repoPath, process.pid);
  if (existingPid && activateInstanceByPid(existingPid)) {
    return;
  }

  // Current instance has no repo — load here
  if (!repositoryPath) {
    await loadRepoInCurrentInstance(repoPath);
    return;
  }

  // Different repo, need new instance
  openProjectInNewInstance(repoPath);
}

// --- App initialization ---
// This method will be called when Electron has finished
// initialization and is ready to create browser windows.
// Some APIs can only be used after this event occurs.
app
  .whenReady()
  .then(async () => {
    log.info("App ready.");

    const observability = startObservability({
      logsDir: app.getPath("logs"),
      log,
      confirmGrant: createGrantConfirmer({
        showMessageBox: (opts) =>
          mainWindow && !mainWindow.isDestroyed()
            ? dialog.showMessageBox(mainWindow, opts)
            : dialog.showMessageBox(opts),
      }).confirm,
    });
    observabilityHooks = observability;
    observability.markAppReady();

    ipcMain.handle(ipcEvent.LOAD_RUNTIME_SETTINGS, () => {
      return {
        token: parsedArgs.values?.token,
      } as RuntimeSettings;
    });

    let changingEndpoint = false;
    ipcMain.handle(
      ipcEvent.CHANGE_REPOSITORY_ENDPOINT,
      async (event, root: string, previous: string | null, target: string) => {
        const active = () =>
          isValidRepositoryPath &&
          root === repositoryPath &&
          event.sender === mainWindow.webContents &&
          event.senderFrame === mainWindow.webContents.mainFrame;
        if (changingEndpoint || !active())
          throw new Error("Inactive workspace");
        changingEndpoint = true;
        try {
          return await changeEndpoint(root, previous, target, async (url) => {
            if (!active()) return false;
            const result = await dialog.showMessageBox(mainWindow, {
              type: "question",
              buttons: ["Cancel", "Change server"],
              defaultId: 0,
              cancelId: 0,
              message: "Change the server for this workspace?",
              detail: [
                root,
                "",
                "Current: " + (previous ?? "Local only"),
                "New: " + url,
                "",
                "Future sync and push operations will use this server.",
              ].join("\n"),
            });
            return result.response === 1 && active();
          });
        } finally {
          changingEndpoint = false;
        }
      }
    );
    ipcMain.handle(ipcEvent.UNLOAD_REPOSITORY, () => {
      unloadRepository();
    });

    ipcMain.handle(ipcEvent.LOAD_REPOSITORY, (_event, repoPath: unknown) =>
      loadRepository(
        repoPath,
        repositoryPath,
        async (candidate) => {
          isValidRepositoryPath = await setRepositoryPathAndInitFS(candidate);
          if (isValidRepositoryPath) {
            recordRecentProject(candidate);
            registerOpenInstance(process.pid, candidate);
          }
          return isValidRepositoryPath;
        },
        askToAddRepository,
        isLoreRepository
      )
    );

    // Build-time check, not is.dev: production builds then drop the installer
    // and its dependencies (jszip, unzip-crx-3, …) from the bundle entirely.
    if (import.meta.env.DEV) {
      const {
        default: installExtension,
        REACT_DEVELOPER_TOOLS,
        REDUX_DEVTOOLS,
      } = await import("electron-devtools-installer");

      installExtension([REACT_DEVELOPER_TOOLS, REDUX_DEVTOOLS])
        .then(([redux, react]) =>
          log.info(`Added Extensions: ${redux.name}, ${react.name}`)
        )
        .catch((err) => log.error("Error installing extensions:", err));
    }

    // Set app user model id for windows
    electronApp.setAppUserModelId("com.epicgames.lore-desktop.electron");

    // Default open or close DevTools by F12 in development
    // and ignore CommandOrControl + R in production.
    // see https://github.com/alex8088/electron-toolkit/tree/master/packages/utils
    app.on("browser-window-created", (_, window) => {
      optimizer.watchWindowShortcuts(window);
      log.info("Browser window created.");
    });

    const instanceLifecycle = createInstanceLifecycleCallbacks({
      pid: process.pid,
      normalizeRepositoryPath: normalizeRepositoryPathAsync,
      setRepositoryPathAndInitFS,
      setIsValidRepositoryPath: (isValid) => {
        isValidRepositoryPath = isValid;
      },
      unloadRepository,
      registerOpenInstance,
      unregisterOpenInstance,
      prepareMovedRepository,
      startDeferredWatcher,
      removeRepositoryRecords,
      rebuildMenuWithRecentProjects: () => {
        refreshRecentProjectsWithoutBlocking().catch((error: unknown) => {
          log.error("Open Recent refresh failed:", error);
        });
      },
    });
    initLoreIPC(
      ipcMain,
      getBroadcastingViews,
      () => repositoryPath,
      (args) => trackCommandStart(args),
      (commandId) => trackCommandEnd(commandId),
      (commandId, events) => recordCommandEvents(commandId, events),
      async (target) => {
        const { response } = await dialog.showMessageBox(mainWindow, {
          type: "question",
          buttons: ["Continue", "Cancel"],
          defaultId: 1,
          cancelId: 1,
          title: "Confirm Repository Location",
          message: `Put the repository in ${displayPath(target)}?`,
          detail:
            "This location was not chosen with Browse. Continue only if you entered it yourself.",
        });
        return response === 0;
      },
      observability.loreObservability,
      async (repositoryPath) =>
        confirmInstanceDelete(
          mainWindow,
          repositoryPath,
          await countUncommittedChanges(repositoryPath)
        ),
      (repositoryPath, targetPath) =>
        confirmInstanceMove(mainWindow, repositoryPath, targetPath),
      instanceLifecycle.onInstanceMoved,
      instanceLifecycle.onInstanceDeleted
    );

    // Initialize custom protocol handler for serving images
    initProtocolHandlers(() => repositoryPath);
    initDescriptionImageIPC(
      ipcMain,
      () => repositoryPath,
      undefined,
      observability.descriptionImageRecorder
    );

    initPluginProtocol(getPluginResolvedPath);

    applyAppIdentity();
    // Only the single-instance lock holder runs it, so two scrubs never race.
    // Other writers (a spawned instance left running, even an old build) need
    // no lock: the scrub overwrites secrets in place and moves no byte, so
    // their appends are kept.
    if (app.hasSingleInstanceLock()) {
      scrubLegacyLogCredentials({
        mainLogPath: log.transports.file.getFile().path,
        markerPath: path.join(app.getPath("userData"), LOG_SCRUB_MARKER),
      });
    }
    setupDatabase();
    setReduxStateScope(repositoryPathFromArgs);
    cleanupStaleInstances();
    cleanupStaleInstanceCaches(instanceSessionDataDir);
    rebuildMenuWithRecentProjects();

    const appSettings = await loadAppSettings();

    initDbIPC(ipcMain);
    initPerformanceSettingsIPC(ipcMain);
    // After setupDatabase: it reads the stored consent choice.
    observability.afterDatabaseReady(ipcMain);
    initAutoUpdaterIPC(ipcMain);

    const mainBrowserView = createWindow(appSettings);
    ensureConsoleViewIfExpanded(consoleHost, consoleExpanded);

    // Discovery + activation happen here; shutdown is wired in below.
    await initPluginManager({
      ipcMain,
      mainWindow: mainBrowserView,
      devPaths: parsedArgs.values.pluginDevPath,
      // Defensive: mainWindow/consoleView may be destroyed on quit; the
      // manager filters out destroyed webContents before sending, so we
      // simply skip null refs here.
      getWebContents: () => {
        const targets: Electron.WebContents[] = [];
        if (mainWindow && !mainWindow.isDestroyed()) {
          targets.push(mainWindow.webContents);
        }
        targets.push(consoleTarget());
        return targets;
      },
      getCurrentRepository: () => {
        if (!isValidRepositoryPath || !repositoryPath) return null;
        return { path: repositoryPath, name: path.basename(repositoryPath) };
      },
    });

    const pluginRuntime = getMainPluginRuntime();
    if (pluginRuntime) {
      initPluginManagementIPC(ipcMain, pluginRuntime);
    } else {
      log.error(
        "[plugins] runtime unavailable; plugin management IPC not registered"
      );
    }

    // Initialize auto-updater
    initAutoUpdater(mainBrowserView);

    // Auto-check for updates on startup (production only)
    if (app.isPackaged) {
      // Delay to allow UI to load first
      setTimeout(() => {
        void checkForUpdates();
      }, 3000);
    }

    ipcMain.handle(
      ipcEvent.CHECK_REPOSITORY_EXISTS,
      (_event, repoPath: string) => {
        return existsSync(repoPath);
      }
    );

    ipcMain.handle(ipcEvent.DELETE_REPOSITORY, async (_event, key: unknown) => {
      const result = await deleteRepository(key, {
        isRepository: isLoreRepository,
        countUncommittedChanges,
        confirm: ({ shownPath, uncommittedChanges }) =>
          confirmRepositoryDelete(mainWindow, shownPath, uncommittedChanges),
        moveToTrash: (repoPath) => shell.trashItem(repoPath),
      });
      if (result.ok) rebuildMenuWithRecentProjects();
      return result;
    });

    ipcMain.handle(
      ipcEvent.CONFIRM_REPOSITORY_ADMISSION,
      (_event, key: unknown, rawPath: unknown) =>
        confirmRepositoryAdmission(key, rawPath, askToAddRepository)
    );

    // Removes the leftovers of an interrupted clone, which the repository check
    // above would reject as invalid. Authority comes from the clone-target
    // registry rather than the renderer's word — see fs/cloneTargets.ts.
    ipcMain.handle(
      ipcEvent.CLEANUP_PARTIAL_CLONE,
      async (event, repoPath: string, cloneOwner: string) => {
        await deletePartialCloneTarget(
          repoPath,
          scopedCloneOwner(event.sender.id, String(cloneOwner))
        );
      }
    );

    ipcMain.handle(ipcEvent.CREATE_SCRATCH_CLONE_DIRECTORY, () =>
      createScratchCloneDirectory()
    );

    ipcMain.handle(
      ipcEvent.DELETE_SCRATCH_CLONE,
      (_event, scratchPath: unknown) =>
        deleteScratchClone(scratchPath, isLoreRepository)
    );

    ipcMain.handle(ipcEvent.OPEN_REPOSITORY_FOLDER, (_event, key: unknown) =>
      openRepositoryFolder(key)
    );

    initDefaultRepositoryLocationIPC(ipcMain, () => app.getPath("home"));

    ipcMain.handle(
      ipcEvent.OPEN_DIRECTORY,
      (event, purpose: unknown, defaultPath: unknown) =>
        openDirectoryForPurpose(
          BrowserWindow.fromWebContents(event.sender),
          purpose,
          defaultPath
        )
    );

    ipcMain.handle(ipcEvent.OPEN_FILE, handleOpenFile);
    ipcMain.handle(ipcEvent.OPEN_VIEW_FILE, handleOpenViewFile);

    ipcMain.handle(
      ipcEvent.GET_REPOSITORY_PATH,
      async (_event, filePath = "") => {
        await repositoryPathReady;
        // lexicalOnly: returns a path string to the renderer; no syscall here,
        // and the path may not exist yet.
        const fullPath = filePath
          ? await resolveInsideDirectory(repositoryPath, filePath, {
              lexicalOnly: true,
            })
          : repositoryPath;

        return {
          path: fullPath,
          isValidRepositoryPath,
          // The marker lives inside an ordinary repository's folder but
          // outside a virtual clone's mount (FUSE/SWFS); its absence is the
          // existing admission-time signal for "virtualized" (loadRepository.ts).
          isVirtualized:
            isValidRepositoryPath && !hasRepositoryMarker(repositoryPath),
        };
      }
    );

    // Separate from GET_REPOSITORY_PATH so the path getter never waits on the
    // instance list. UNKNOWN if another repository loaded during the read.
    ipcMain.handle(ipcEvent.GET_REPOSITORY_VFS_TYPE, loadedVfsType);

    ipcMain.handle(
      ipcEvent.GET_PATH_BASENAME,
      (_event, pathToNormalize: string) => {
        return path.basename(pathToNormalize);
      }
    );

    // Canonicalise a repo path on disk (realpath + casing/separator fixes) so
    // the renderer hashes the same string regardless of how the repo was
    // opened. Without this, a clone/create/click stores the verbatim path while
    // a later [ALT]-menu reopen stores the realpath'd one, producing two list
    // entries for the same repo.
    ipcMain.handle(
      ipcEvent.NORMALIZE_REPOSITORY_PATH,
      (_event, rawPath: string) => normalizeRepositoryPath(rawPath)
    );

    ipcMain.handle(ipcEvent.OPEN_LOGS, (_event) => {
      const logPath = app.getPath("logs");
      shell.openPath(logPath);
    });

    // Set before the await so a GET_REPOSITORY_PATH that lands mid-check
    // waits on this call rather than reading the stale default. Caught here,
    // unlike the renderer-facing callers: an inconclusive check has nothing
    // to retry against at startup, and letting it reject would skip every
    // handler registered below.
    const startupCheck = setRepositoryPathAndInitFS(
      repositoryPathFromArgs
    ).catch(() => false);
    repositoryPathReady = startupCheck;
    isValidRepositoryPath = await startupCheck;
    if (isValidRepositoryPath && repositoryPathFromArgs) {
      recordRecentProject(repositoryPathFromArgs);
      registerOpenInstance(process.pid, repositoryPathFromArgs);
      admitCommandLineRepository(
        repositoryPathFromArgs,
        Boolean(process.env.LORE_SPAWNED),
        isLoreRepository
      );
    }

    ipcMain.on(
      ipcEvent.CONSOLE_SET_HEIGHT,
      // Throttle helps in case close events come in and they are broadcasted and processed
      // back at a different order, causing a jittery experience
      throttle(
        { interval: CONSOLE_SET_HEIGHT_THROTTLE_TIME },
        (_event, height: number) => {
          const [, ch] = mainWindow.getContentSize();
          consoleHeight = Math.max(
            CONSOLE_HEIGHT_MINIMIZED,
            Math.min(height, ch / 2)
          );

          const wasExpanded = consoleExpanded;
          consoleExpanded = consoleHeight > CONSOLE_HEIGHT_MINIMIZED;

          ensureConsoleViewIfExpanded(consoleHost, consoleExpanded);
          applyConsoleExpansion(wasExpanded, consoleExpanded, consoleHost.send);

          layout();
        }
      )
    );

    ipcMain.handle(ipcEvent.CONSOLE_GET_INSET, () => consoleHeight);

    ipcMain.on(
      ipcEvent.CONSOLE_SET_PROCESS_MONITOR_EXPANDED,
      (_event, expanded: boolean) => {
        mainWindow.webContents.send(
          ipcEvent.SET_PROCESS_MONITOR_EXPANDED,
          expanded
        );
      }
    );
    ipcMain.on(ipcEvent.UPDATE_PROCESSES_STATE, (_event, state) => {
      mainWindow.webContents.send(ipcEvent.CONSOLE_GET_PROCESSES_STATE, state);
    });
    ipcMain.on(ipcEvent.CONSOLE_READY, (event) => {
      if (consoleView && event.sender === consoleView.webContents) {
        consoleHost.markReady(() => {
          if (consoleExpanded) {
            applyConsoleExpansion(false, true, consoleHost.send);
          }
        });
      }
    });

    app.on("activate", function () {
      if (BrowserWindow.getAllWindows().length === 0) {
        browserWindowShown = false;
        consoleView = undefined;
        consoleHost.reset();
        createWindow();
        ensureConsoleViewIfExpanded(consoleHost, consoleExpanded);
        layout();
      } else {
        focusMainWindow();
      }
    });
  })
  .catch((e) => {
    log.error((e as Error).message);
  });

setupShutDown(app, async () => {
  beginHandleShutdown();
  unregisterOpenInstance(process.pid);
  // Before shutdownPlugins: the management handlers call into the runtime, so
  // they must stop accepting invokes while it is still alive. Awaited because
  // it also drains the lifecycle queue, so no already-queued operation can
  // mutate the runtime after shutdownPlugins has torn it down.
  await shutdownPluginManagementIPC(ipcMain);
  // Plugins first: their deactivation may still write to plugin_registry,
  // so the DB must remain open until every plugin has finished deactivating.
  await callAsync(shutdownPlugins);
  // Before shutdownDbIPC: a consent save still accepted would hit a closed
  // database. After the plugins, whose records go to the journal, not the DB.
  observabilityHooks?.beforeDatabaseClose();
  const [branchPushesDrained, handleClosesDrained, vfsTypeReadsIdle] =
    await Promise.all([
      branchPushes.closeWithin(QUIT_CLOSE_CAP_MS),
      drainHandleClosesWithin(QUIT_CLOSE_CAP_MS),
      closeVfsTypeReadsWithin(QUIT_CLOSE_CAP_MS),
    ]);
  const branchPushesIdle = branchPushesDrained && handleClosesDrained;
  await Promise.all([
    callAsync(shutdownFsIPC),
    callAsync(shutdownDescriptionImageIPC),
    callAsync(shutdownDbIPC),
    // Cancel+kill any in-flight scan/clone worker so no SDK child process leaks.
    callAsync(shutdownLoreWorker),
    callAsync(() =>
      shutdownLoreIPC({
        callsStillRunning: !branchPushesIdle || !vfsTypeReadsIdle,
      })
    ),
    callAsync(shutdownAutoUpdaterIPC),
  ]);
  // After the workers stop, so their last records reach the journal.
  await observabilityHooks?.afterWorkersStopped(1500);
});
