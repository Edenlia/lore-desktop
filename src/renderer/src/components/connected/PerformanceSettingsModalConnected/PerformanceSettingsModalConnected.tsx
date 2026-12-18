// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  Button,
  Divider,
  EDSProvider,
  highDensityThemeClass,
  Modal,
  ModalContent,
  ModalFooter,
  ModalHeader,
  ProgressIndicator,
  Switch,
  Text,
  TextField,
} from "@epicgames/eds-react";
import { useAppDispatch, useAppSelector } from "@renderer/state/hooks";
import { closePerformanceSettings } from "@renderer/state/slices/performanceSettingsSlice";
import { spacing } from "@renderer/theme/spacing";
import { type CssProps } from "@renderer/theme/styles";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import type {
  PerformanceSettings,
  PerformanceSettingsError,
  PerformanceSettingsUpdate,
} from "@shared/performanceSettings";

const ERROR_MESSAGE_KEYS: Record<PerformanceSettingsError, string> = {
  invalidUpdate: "performance.settings.saveFailed",
  saveFailed: "performance.settings.saveFailed",
  sharedStoreUpdateFailed: "performance.settings.sharedStore.updateFailed",
  serviceUnavailable: "performance.settings.backgroundService.unavailable",
  serviceStatusFailed: "performance.settings.backgroundService.statusFailed",
  serviceStartFailed: "performance.settings.backgroundService.startFailed",
  serviceStopFailed: "performance.settings.backgroundService.stopFailed",
  serviceUpdateFailed: "performance.settings.backgroundService.updateFailed",
};

// The service can be started or stopped outside the app while the dialog is
// open, so its status is re-read rather than trusted from the first load.
const STATUS_REFRESH_INTERVAL_MS = 5_000;

// A re-read only refreshes the service fields: a failed shared-store read in
// main reports useSharedStore false, which must not uncheck the Shared Store
// switch or disable its folder controls until the next full load.
function mergeServiceFields(
  current: PerformanceSettings | null,
  loaded: PerformanceSettings
): PerformanceSettings {
  if (!current) return loaded;
  return {
    ...current,
    useBackgroundService: loaded.useBackgroundService,
    serviceRunning: loaded.serviceRunning,
    serviceStatusKnown: loaded.serviceStatusKnown,
    serviceAvailable: loaded.serviceAvailable,
    serviceBinaryPath: loaded.serviceBinaryPath,
  };
}

const contentStyle: CssProps = {
  display: "flex",
  flexDirection: "column",
  gap: spacing(3),
};

const sectionStyle: CssProps = {
  display: "flex",
  flexDirection: "column",
  alignItems: "flex-start",
  gap: spacing(1),
};

const pathRowStyle: CssProps = {
  display: "flex",
  alignItems: "flex-end",
  gap: spacing(),
  width: "100%",
};

const pathFieldStyle: CssProps = {
  flex: 1,
  minWidth: 0,
};

const pathButtonMinWidth = 96;

const pathButtonStyle: CssProps = {
  minWidth: pathButtonMinWidth,
};

const loadingRowStyle: CssProps = {
  display: "flex",
  alignItems: "center",
  gap: spacing(1.5),
  padding: spacing(2, 0),
};

export const PerformanceSettingsModalConnected = () => {
  const { t } = useTranslation();
  const dispatch = useAppDispatch();
  const open = useAppSelector((state) => state.performanceSettings.modalOpen);

  const [settings, setSettings] = useState<PerformanceSettings | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  // A translation key; raw IPC and SDK messages are never shown.
  const [errorKey, setErrorKey] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let active = true;
    // The modal stays mounted while closed; drop the last snapshot so a failed
    // load is not followed by a re-read that keeps its stale Shared Store fields.
    setSettings(null);
    setLoading(true);
    setErrorKey(null);
    window.api
      .getPerformanceSettings()
      .then((loaded) => {
        if (active) setSettings(loaded);
      })
      .catch(() => {
        if (active) setErrorKey("performance.settings.loadFailed");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [open]);

  useEffect(() => {
    // Paused while an update runs, which returns fresh state itself; a read
    // started before it is dropped so it cannot overwrite that state.
    if (!open || loading || saving) return;
    let active = true;
    let inFlight = false;
    const refresh = () => {
      if (inFlight) return;
      inFlight = true;
      window.api
        .getPerformanceSettings()
        .then((loaded) => {
          if (!active) return;
          setSettings((current) => mergeServiceFields(current, loaded));
          setErrorKey((key) => {
            if (key === "performance.settings.loadFailed") return null;
            if (
              key === ERROR_MESSAGE_KEYS.serviceStopFailed &&
              loaded.serviceStatusKnown &&
              !loaded.serviceRunning
            ) {
              return null;
            }
            if (
              key === ERROR_MESSAGE_KEYS.serviceUnavailable &&
              loaded.serviceAvailable
            ) {
              return null;
            }
            return key;
          });
        })
        .catch(() => {})
        .finally(() => {
          inFlight = false;
        });
    };
    const intervalId = window.setInterval(refresh, STATUS_REFRESH_INTERVAL_MS);
    window.addEventListener("focus", refresh);
    return () => {
      active = false;
      window.clearInterval(intervalId);
      window.removeEventListener("focus", refresh);
    };
  }, [open, loading, saving]);

  const handleClose = useCallback(() => {
    dispatch(closePerformanceSettings());
  }, [dispatch]);

  const handleOpenChange = useCallback(
    (isOpen: boolean) => {
      if (!isOpen) handleClose();
    },
    [handleClose]
  );

  const applyUpdate = useCallback(async (update: PerformanceSettingsUpdate) => {
    setSaving(true);
    setErrorKey(null);
    try {
      const result = await window.api.setPerformanceSettings(update);
      setSettings(result.settings);
      if (!result.saved && result.error) {
        setErrorKey(ERROR_MESSAGE_KEYS[result.error]);
      }
    } catch {
      setErrorKey("performance.settings.saveFailed");
    } finally {
      setSaving(false);
    }
  }, []);

  const handleBackgroundServiceChange = useCallback(
    (checked: boolean) => {
      void applyUpdate({ useBackgroundService: checked });
    },
    [applyUpdate]
  );

  const handleSharedStoreChange = useCallback(
    (checked: boolean) => {
      void applyUpdate({ useSharedStore: checked });
    },
    [applyUpdate]
  );

  const handlePickSharedStorePath = useCallback(async () => {
    setSaving(true);
    setErrorKey(null);
    try {
      const result = await window.api.pickPerformanceSharedStorePath();
      if (result.settings) {
        setSettings(result.settings);
      }
      if (result.error) {
        setErrorKey(ERROR_MESSAGE_KEYS[result.error]);
      }
    } catch {
      setErrorKey("performance.settings.saveFailed");
    } finally {
      setSaving(false);
    }
  }, []);

  const handleResetSharedStorePath = useCallback(() => {
    void applyUpdate({ clearSharedStorePath: true });
  }, [applyUpdate]);

  if (!open) return null;

  // Turning the service off stays possible so a saved "on" is never stuck.
  const serviceUnavailable =
    settings !== null &&
    !settings.serviceAvailable &&
    !settings.useBackgroundService;

  return (
    <EDSProvider themeClass={highDensityThemeClass}>
      <Modal
        aria-label={t("performance.settings.title")}
        isOpen={open}
        width={640}
        onOpenChange={handleOpenChange}
      >
        <ModalHeader
          eyebrow={t("performance.settings.title")}
          closeLabel={t("performance.settings.aria.close")}
          close={handleClose}
        />
        <ModalContent>
          <div css={contentStyle}>
            {loading && !settings ? (
              <div css={loadingRowStyle}>
                <ProgressIndicator
                  variant="circular"
                  aria-label={t("performance.settings.loading")}
                />
                <Text variant="uiSM">{t("performance.settings.loading")}</Text>
              </div>
            ) : settings ? (
              <>
                <div css={sectionStyle}>
                  <Switch
                    checked={settings.useBackgroundService}
                    disabled={saving || serviceUnavailable}
                    onChange={handleBackgroundServiceChange}
                    label={t("performance.settings.backgroundService.label")}
                  />
                  <Text variant="uiSM" color="secondary">
                    {t("performance.settings.backgroundService.description")}
                  </Text>
                  <Text variant="uiSM" color="secondary">
                    {!settings.serviceStatusKnown
                      ? t("performance.settings.backgroundService.unknown")
                      : settings.serviceRunning
                        ? t("performance.settings.backgroundService.running")
                        : t("performance.settings.backgroundService.stopped")}
                  </Text>
                  {serviceUnavailable &&
                  errorKey !== ERROR_MESSAGE_KEYS.serviceUnavailable ? (
                    <Text variant="uiSM" color="secondary">
                      {t("performance.settings.backgroundService.unavailable")}
                    </Text>
                  ) : null}
                </div>

                <Divider decorative />

                <div css={sectionStyle}>
                  <Switch
                    checked={settings.useSharedStore}
                    disabled={saving}
                    onChange={handleSharedStoreChange}
                    label={t("performance.settings.sharedStore.label")}
                  />
                  <Text variant="uiSM" color="secondary">
                    {t("performance.settings.sharedStore.description")}
                  </Text>
                  <div css={pathRowStyle}>
                    <TextField
                      css={pathFieldStyle}
                      label={t("performance.settings.sharedStorePath.label")}
                      value={settings.sharedStorePath}
                      placeholder={t(
                        "performance.settings.sharedStorePath.default"
                      )}
                      title={settings.sharedStorePath || undefined}
                      readOnly
                      size="sm"
                    />
                    <Button
                      variant="solid"
                      css={pathButtonStyle}
                      disabled={saving || !settings.useSharedStore}
                      onClick={handlePickSharedStorePath}
                    >
                      {t("performance.settings.sharedStorePath.choose")}
                    </Button>
                    {settings.sharedStorePath ? (
                      <Button
                        variant="ghost"
                        css={pathButtonStyle}
                        disabled={saving || !settings.useSharedStore}
                        onClick={handleResetSharedStorePath}
                      >
                        {t("performance.settings.sharedStorePath.reset")}
                      </Button>
                    ) : null}
                  </div>
                </div>
              </>
            ) : null}

            {errorKey !== null ? (
              <div role="alert">
                <Text variant="uiSM" color="critical">
                  {t(errorKey)}
                </Text>
              </div>
            ) : null}
          </div>
        </ModalContent>
        <ModalFooter
          closeButton={
            <Button variant="solid" onClick={handleClose}>
              {t("close")}
            </Button>
          }
        />
      </Modal>
    </EDSProvider>
  );
};
