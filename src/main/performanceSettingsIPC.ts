// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { existsSync } from "fs";

import { lore } from "@lore-vcs/sdk";
import {
  LoreErrorCode,
  LoreEventTag,
  LoreLogLevel,
} from "@lore-vcs/sdk/types/enums";
import { ipcEvent } from "@shared/ipcEvents";
import { stripLocationSuffix, stripVariantSuffix } from "@shared/loreErrors";
import { BrowserWindow, dialog } from "electron";
import log from "electron-log";

import { loadAppSettings, saveAppSettings } from "./database/database";

import type { LoreEvent } from "@lore-vcs/sdk/types/events";
import type {
  PerformanceSettings,
  PerformanceSettingsError,
  PerformanceSettingsResult,
  PerformanceSettingsUpdate,
  PerformanceSharedStorePickResult,
} from "@shared/performanceSettings";

export interface PerformanceLoreSdk {
  sharedStoreInfo(
    globals: object,
    args: object
  ): { asyncIter(): AsyncIterable<LoreEvent> };
  sharedStoreSetUseAutomatically(
    globals: object,
    args: { enabled: boolean }
  ): { asyncIter(): AsyncIterable<LoreEvent> };
  serviceStatus(
    globals: object,
    args: object
  ): { asyncIter(): AsyncIterable<LoreEvent> };
  serviceSetUseAutomatically(
    globals: object,
    args: { enabled: boolean }
  ): { asyncIter(): AsyncIterable<LoreEvent> };
  serviceStart(
    globals: object,
    args: object
  ): { asyncIter(): AsyncIterable<LoreEvent> };
  serviceStop(
    globals: object,
    args: object
  ): { asyncIter(): AsyncIterable<LoreEvent> };
}

interface PerformanceSettingsDeps {
  sdk?: PerformanceLoreSdk;
  loadSettings?: typeof loadAppSettings;
  saveSettings?: typeof saveAppSettings;
  showOpenDialog?: (
    window: Electron.BrowserWindow | null,
    options: Electron.OpenDialogOptions
  ) => Promise<Electron.OpenDialogReturnValue>;
  showMessageBox?: (
    window: Electron.BrowserWindow | null,
    options: Electron.MessageBoxOptions
  ) => Promise<{ response: number }>;
  now?: () => number;
  pathExists?: (targetPath: string) => boolean;
}

const CONFIRM_DECLINE_COOLDOWN_MS = 30_000;

function describePerformanceChange(update: PerformanceSettingsUpdate): string {
  const parts: string[] = [];
  if (update.useBackgroundService !== undefined) {
    parts.push(
      update.useBackgroundService
        ? "enable and start the Lore background service"
        : "disable and stop the Lore background service"
    );
  }
  if (update.useSharedStore !== undefined) {
    parts.push(
      update.useSharedStore
        ? "use a shared store for new clones"
        : "stop using a shared store for new clones"
    );
  }
  if (update.clearSharedStorePath) {
    parts.push("reset the shared store folder to the system default");
  }
  return parts.join(", and ");
}

interface ClonePerformanceOverrides {
  sharedStorePath?: string;
}

interface SdkCallResult {
  status: number;
  errorMessage?: string;
}

async function runSdkCall(
  iterable: AsyncIterable<LoreEvent>,
  onEvent?: (event: LoreEvent) => void
): Promise<SdkCallResult> {
  let status = 1;
  let completed = false;
  let errorMessage: string | undefined;
  try {
    for await (const event of iterable) {
      onEvent?.(event);
      if (event.tag === LoreEventTag.COMPLETE) {
        status = event.data.status;
        completed = true;
        errorMessage ??= event.data.error?.message || undefined;
      } else if (
        event.tag === LoreEventTag.LOG &&
        event.data.level === LoreLogLevel.ERROR
      ) {
        errorMessage = event.data.message;
      }
    }
  } catch (error) {
    // The SDK rethrows a failed call as a LoreError after COMPLETE; its status
    // is already recorded, and its message carries raw paths and config keys.
    if (!completed || status === 0) throw error;
  }
  return {
    status,
    ...(errorMessage
      ? {
          errorMessage: stripLocationSuffix(stripVariantSuffix(errorMessage)),
        }
      : {}),
  };
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function getClonePerformanceOverrides(
  loadSettings: typeof loadAppSettings = loadAppSettings,
  sdk: Pick<PerformanceLoreSdk, "sharedStoreInfo"> = lore
): Promise<ClonePerformanceOverrides> {
  let stored;
  try {
    stored = loadSettings();
  } catch (error) {
    log.warn("Could not read performance settings for clone:", error);
    return {};
  }

  const customPath =
    typeof stored.performanceSharedStorePath === "string"
      ? stored.performanceSharedStorePath.trim()
      : "";
  if (!customPath) return {};

  let useAutomatically = false;
  try {
    const res = await runSdkCall(
      sdk.sharedStoreInfo({}, {}).asyncIter(),
      (event) => {
        if (event.tag === LoreEventTag.SHARED_STORE_INFO) {
          useAutomatically = Boolean(event.data.useAutomatically);
        }
      }
    );
    if (res.status !== 0) {
      log.warn(
        "sharedStoreInfo returned non-zero status for clone:",
        res.status,
        res.errorMessage
      );
      return {};
    }
  } catch (error) {
    log.warn("Could not read shared store info for clone:", error);
    return {};
  }

  return useAutomatically ? { sharedStorePath: customPath } : {};
}

function parseUpdate(raw: unknown): PerformanceSettingsUpdate | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const update: PerformanceSettingsUpdate = {};
  if (typeof obj.useSharedStore === "boolean") {
    update.useSharedStore = obj.useSharedStore;
  }
  if (typeof obj.useBackgroundService === "boolean") {
    update.useBackgroundService = obj.useBackgroundService;
  }
  if (obj.clearSharedStorePath === true) {
    update.clearSharedStorePath = true;
  }
  return update;
}

export function createPerformanceSettingsController(
  deps: PerformanceSettingsDeps = {}
) {
  const sdk: PerformanceLoreSdk = deps.sdk ?? lore;
  const loadSettings = deps.loadSettings ?? loadAppSettings;
  const saveSettings = deps.saveSettings ?? saveAppSettings;
  const pathExists = deps.pathExists ?? existsSync;
  const showOpenDialog =
    deps.showOpenDialog ??
    ((window, options) =>
      window
        ? dialog.showOpenDialog(window, options)
        : dialog.showOpenDialog(options));
  const showMessageBox =
    deps.showMessageBox ??
    ((window, options) =>
      window
        ? dialog.showMessageBox(window, options)
        : dialog.showMessageBox(options));
  const now = deps.now ?? Date.now;

  let pickDialogOpen = false;
  let updateInProgress = false;
  let confirmDeclinedAt = -Infinity;
  // The SDK offers no way to ask whether a service executable is configured,
  // so this is learned from a start that fails with SERVICE_UNAVAILABLE. Kept
  // for the session: retrying cannot succeed until the user configures Lore.
  let serviceExecutableMissing = false;

  const confirmUpdate = async (
    window: Electron.BrowserWindow | null,
    update: PerformanceSettingsUpdate
  ): Promise<boolean> => {
    if (now() - confirmDeclinedAt < CONFIRM_DECLINE_COOLDOWN_MS) return false;
    try {
      const { response } = await showMessageBox(window, {
        type: "question",
        buttons: ["Apply change", "Cancel"],
        defaultId: 1,
        cancelId: 1,
        title: "Lore Desktop",
        message: "Update Lore performance settings?",
        detail: `Lore Desktop will ${describePerformanceChange(update)}.`,
      });
      const approved = response === 0;
      if (!approved) confirmDeclinedAt = now();
      return approved;
    } catch {
      confirmDeclinedAt = now();
      return false;
    }
  };

  const readState = async (): Promise<PerformanceSettings> => {
    const stored = loadSettings();
    let sharedStoreAuto = false;
    let serviceRunning = false;
    let serviceStatusKnown = false;
    let serviceBinaryPath = "";

    try {
      const sharedRes = await runSdkCall(
        sdk.sharedStoreInfo({}, {}).asyncIter(),
        (event) => {
          if (event.tag === LoreEventTag.SHARED_STORE_INFO) {
            sharedStoreAuto = Boolean(event.data.useAutomatically);
          }
        }
      );
      if (sharedRes.status !== 0) {
        log.warn(
          "sharedStoreInfo returned non-zero status:",
          sharedRes.status,
          sharedRes.errorMessage
        );
      }
    } catch (error) {
      log.warn("Could not read shared store info:", error);
    }

    try {
      const serviceRes = await runSdkCall(
        sdk.serviceStatus({}, {}).asyncIter(),
        (event) => {
          if (event.tag === LoreEventTag.SERVICE_STATUS) {
            serviceRunning = Boolean(event.data.running);
            serviceBinaryPath = event.data.binaryPath || "";
            serviceStatusKnown = true;
          }
        }
      );
      if (serviceRes.status !== 0) {
        serviceStatusKnown = false;
        serviceRunning = false;
        log.warn(
          "serviceStatus returned non-zero status:",
          serviceRes.status,
          serviceRes.errorMessage
        );
      }
    } catch (error) {
      serviceStatusKnown = false;
      serviceRunning = false;
      log.warn("Could not read Lore service status:", error);
    }

    if (serviceRunning) serviceExecutableMissing = false;

    // The switch shows whether Lore will use the service (the saved
    // preference), not whether it runs; serviceRunning carries the real state.
    const useBackgroundService =
      stored.performanceUseBackgroundService === true;

    return {
      useSharedStore: sharedStoreAuto,
      sharedStorePath:
        typeof stored.performanceSharedStorePath === "string"
          ? stored.performanceSharedStorePath
          : "",
      useBackgroundService,
      serviceRunning,
      serviceStatusKnown,
      serviceAvailable: serviceRunning || !serviceExecutableMissing,
      serviceBinaryPath,
    };
  };

  const applyUpdate = async (
    raw: unknown,
    window: Electron.BrowserWindow | null = null
  ): Promise<PerformanceSettingsResult> => {
    const update = parseUpdate(raw);
    if (
      !update ||
      (update.useSharedStore === undefined &&
        update.useBackgroundService === undefined &&
        !update.clearSharedStorePath)
    ) {
      return {
        settings: await readState(),
        saved: false,
        error: "invalidUpdate",
      };
    }

    if (updateInProgress) {
      return {
        settings: await readState(),
        saved: false,
      };
    }

    const serviceBlocked = Boolean(
      update.useBackgroundService && serviceExecutableMissing
    );
    const applicable: PerformanceSettingsUpdate = serviceBlocked
      ? { ...update, useBackgroundService: undefined }
      : update;
    if (
      serviceBlocked &&
      applicable.useSharedStore === undefined &&
      !applicable.clearSharedStorePath
    ) {
      return {
        settings: await readState(),
        saved: false,
        error: "serviceUnavailable",
      };
    }

    updateInProgress = true;
    try {
      // Plugins share window.api, so mutating machine-wide Lore service or
      // shared-store defaults requires an explicit user answer in main's dialog.
      if (!(await confirmUpdate(window, applicable))) {
        return {
          settings: await readState(),
          saved: false,
        };
      }

      const errors: PerformanceSettingsError[] = [];
      const fail = (
        code: PerformanceSettingsError,
        context: string,
        detail: string
      ) => {
        log.warn(`Performance settings: ${context}:`, detail);
        errors.push(code);
      };
      const failSdk = (
        code: PerformanceSettingsError,
        context: string,
        res: SdkCallResult
      ) =>
        fail(code, context, `status ${res.status}: ${res.errorMessage ?? ""}`);

      if (update.useSharedStore !== undefined) {
        try {
          const res = await runSdkCall(
            sdk
              .sharedStoreSetUseAutomatically(
                {},
                { enabled: update.useSharedStore }
              )
              .asyncIter()
          );
          if (res.status !== 0) {
            failSdk("sharedStoreUpdateFailed", "shared store update", res);
          }
        } catch (error) {
          fail(
            "sharedStoreUpdateFailed",
            "shared store update",
            describeError(error)
          );
        }
      }

      if (update.clearSharedStorePath) {
        try {
          saveSettings({ performanceSharedStorePath: "" });
        } catch (error) {
          fail("saveFailed", "shared store path reset", describeError(error));
        }
      }

      if (serviceBlocked) {
        errors.push("serviceUnavailable");
      }

      const runLifecycle = async (
        start: boolean,
        context: string
      ): Promise<boolean> => {
        const res = await runSdkCall(
          (start
            ? sdk.serviceStart({}, {})
            : sdk.serviceStop({}, {})
          ).asyncIter()
        );
        if (res.status === 0) return true;
        if (start && res.status === LoreErrorCode.SERVICE_UNAVAILABLE) {
          serviceExecutableMissing = true;
          failSdk("serviceUnavailable", context, res);
        } else {
          failSdk(
            start ? "serviceStartFailed" : "serviceStopFailed",
            context,
            res
          );
        }
        return false;
      };

      const setServiceUseAutomatically = async (
        enabled: boolean
      ): Promise<boolean> => {
        const res = await runSdkCall(
          sdk.serviceSetUseAutomatically({}, { enabled }).asyncIter()
        );
        if (res.status === 0) return true;
        failSdk("serviceUpdateFailed", "service auto-use update", res);
        return false;
      };

      const enableService = async (): Promise<boolean> => {
        let wasRunning: boolean | undefined;
        try {
          const statusRes = await runSdkCall(
            sdk.serviceStatus({}, {}).asyncIter(),
            (event) => {
              if (event.tag === LoreEventTag.SERVICE_STATUS) {
                wasRunning = Boolean(event.data.running);
              }
            }
          );
          if (statusRes.status !== 0 || wasRunning === undefined) {
            failSdk("serviceStatusFailed", "service status", statusRes);
            return false;
          }
        } catch (error) {
          fail("serviceStatusFailed", "service status", describeError(error));
          return false;
        }

        try {
          if (!wasRunning && !(await runLifecycle(true, "service start"))) {
            return false;
          }
        } catch (error) {
          fail("serviceStartFailed", "service start", describeError(error));
          return false;
        }

        try {
          if (await setServiceUseAutomatically(true)) return true;
        } catch (error) {
          fail(
            "serviceUpdateFailed",
            "service auto-use update",
            describeError(error)
          );
        }

        if (!wasRunning) {
          try {
            await runLifecycle(false, "service state restore");
          } catch (error) {
            fail(
              "serviceStopFailed",
              "service state restore",
              describeError(error)
            );
          }
        }
        return false;
      };

      // Needs no status read, since serviceStop succeeds when nothing runs: a
      // failed or stale read must not skip the stop. Auto-use goes off first so
      // Lore stops using the service even if the stop itself fails.
      const disableService = async (): Promise<boolean> => {
        try {
          if (!(await setServiceUseAutomatically(false))) return false;
        } catch (error) {
          fail(
            "serviceUpdateFailed",
            "service auto-use update",
            describeError(error)
          );
          return false;
        }
        try {
          await runLifecycle(false, "service stop");
        } catch (error) {
          fail("serviceStopFailed", "service stop", describeError(error));
        }
        return true;
      };

      if (applicable.useBackgroundService !== undefined) {
        const enable = applicable.useBackgroundService;
        let priorSaved: boolean | undefined;
        let savedToDb = false;
        try {
          priorSaved = loadSettings().performanceUseBackgroundService;
          saveSettings({ performanceUseBackgroundService: enable });
          savedToDb = true;
        } catch (error) {
          fail(
            "saveFailed",
            "background service setting",
            describeError(error)
          );
        }

        if (savedToDb) {
          const applied = enable
            ? await enableService()
            : await disableService();
          if (!applied) {
            try {
              saveSettings({ performanceUseBackgroundService: priorSaved });
            } catch (revertDbError) {
              fail(
                "saveFailed",
                "background service setting restore",
                describeError(revertDbError)
              );
            }
          }
        }
      }

      const settings = await readState();
      return {
        settings,
        saved: errors.length === 0,
        ...(errors.length > 0 ? { error: errors[0] } : {}),
      };
    } finally {
      updateInProgress = false;
    }
  };

  const pickSharedStorePath = async (
    window: Electron.BrowserWindow | null
  ): Promise<PerformanceSharedStorePickResult> => {
    if (pickDialogOpen) {
      return { canceled: true };
    }
    pickDialogOpen = true;
    try {
      const current = loadSettings().performanceSharedStorePath;
      const picked = await showOpenDialog(window, {
        title: "Choose Shared Store Folder",
        buttonLabel: "Choose",
        properties: ["openDirectory", "createDirectory"],
        ...(typeof current === "string" && current && pathExists(current)
          ? { defaultPath: current }
          : {}),
      });
      if (picked.canceled || picked.filePaths.length === 0) {
        return { canceled: true };
      }
      saveSettings({ performanceSharedStorePath: picked.filePaths[0] });
      return {
        canceled: false,
        settings: await readState(),
      };
    } catch (error) {
      log.warn(
        "Performance settings: shared store folder:",
        describeError(error)
      );
      return { canceled: false, error: "saveFailed" };
    } finally {
      pickDialogOpen = false;
    }
  };

  return { readState, applyUpdate, pickSharedStorePath };
}

export function initPerformanceSettingsIPC(
  ipcMain: Electron.IpcMain,
  deps: PerformanceSettingsDeps = {}
) {
  const controller = createPerformanceSettingsController(deps);

  ipcMain.handle(ipcEvent.PERFORMANCE_SETTINGS_GET, () =>
    controller.readState()
  );
  ipcMain.handle(ipcEvent.PERFORMANCE_SETTINGS_SET, (event, update: unknown) =>
    controller.applyUpdate(update, BrowserWindow.fromWebContents(event.sender))
  );
  ipcMain.handle(
    ipcEvent.PERFORMANCE_SETTINGS_PICK_SHARED_STORE_PATH,
    (event) =>
      controller.pickSharedStorePath(
        BrowserWindow.fromWebContents(event.sender)
      )
  );
}
