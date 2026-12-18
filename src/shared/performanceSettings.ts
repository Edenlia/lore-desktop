// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

export interface PerformanceSettings {
  useSharedStore: boolean;
  sharedStorePath: string;
  useBackgroundService: boolean;
  serviceRunning: boolean;
  // False when the last status read failed, so serviceRunning is a guess.
  serviceStatusKnown: boolean;
  // False once a start attempt found no service executable to launch.
  serviceAvailable: boolean;
  serviceBinaryPath: string;
}

// Main returns a code, not SDK text, so file paths and config keys from Lore
// errors never reach the UI; the renderer translates it.
export type PerformanceSettingsError =
  | "invalidUpdate"
  | "saveFailed"
  | "sharedStoreUpdateFailed"
  | "serviceUnavailable"
  | "serviceStatusFailed"
  | "serviceStartFailed"
  | "serviceStopFailed"
  | "serviceUpdateFailed";

export interface PerformanceSettingsUpdate {
  useSharedStore?: boolean;
  useBackgroundService?: boolean;
  clearSharedStorePath?: boolean;
}

export interface PerformanceSettingsResult {
  settings: PerformanceSettings;
  saved: boolean;
  error?: PerformanceSettingsError;
}

export interface PerformanceSharedStorePickResult {
  canceled: boolean;
  settings?: PerformanceSettings;
  error?: PerformanceSettingsError;
}

export const PERFORMANCE_SETTING_KEYS = [
  "performanceSharedStorePath",
  "performanceUseBackgroundService",
] as const;
