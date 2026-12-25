// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import { keyframes } from "@emotion/react";
import {
  Button,
  Text,
  EDSProvider,
  highDensityThemeClass,
  Modal,
  ModalHeader,
  ModalContent,
  TextField,
  themeVars,
} from "@epicgames/eds-react";
import { RepositoryViewModalConnected } from "@renderer/components/connected/RepositoryViewModalConnected";
import { Popover } from "@renderer/components/Popover";
import { loreLoadRepository } from "@renderer/state/actions/loreLoadRepository";
import { loreRepositoryList } from "@renderer/state/actions/loreRepositoryList";
import {
  useAppSelector,
  useAppDispatch,
  useAppStore,
} from "@renderer/state/hooks";
import { lastLoadedRepositorySelector } from "@renderer/state/selectors/lastLoadedRepositorySelector";
import { repositoryWriteInFlightSelector } from "@renderer/state/selectors/repositoryWriteInFlightSelector";
import { spacing } from "@renderer/theme/spacing";
import { repositoryEndpoint } from "@shared/repositoryEndpoint";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { shallowEqual } from "react-redux";

import type { RootState } from "@renderer/state/store";

const busySelector = (state: RootState) =>
  repositoryWriteInFlightSelector(state) ||
  state.branches?.isPushingBranch ||
  !!lastLoadedRepositorySelector(state)?.scanCommandId;
const details = (state: RootState) => {
  const repo = lastLoadedRepositorySelector(state);
  if (!repo) return undefined;
  const {
    id,
    repositoryPath,
    repositoryName,
    serverUrl,
    isLocalOnly,
    isAuthless,
    currentUser,
    defaultBranchName,
    localIdentity,
  } = repo;
  return {
    id,
    repositoryPath,
    repositoryName,
    serverUrl,
    isLocalOnly,
    isAuthless,
    currentUser,
    defaultBranchName,
    localIdentity,
  };
};
const tabs = ["connection", "access", "workspace"] as const;
const spin = keyframes({ to: { transform: "rotate(360deg)" } });
const row = {
  display: "flex",
  gap: spacing(2),
  alignItems: "center",
  flexWrap: "wrap" as const,
};
const stack = {
  display: "grid",
  gap: spacing(3),
  minWidth: 0,
  alignContent: "start",
};
export function RepositorySettingsConnected() {
  const repo = useAppSelector(details, shallowEqual);
  return repo ? (
    <Settings
      key={JSON.stringify([repo.repositoryPath, repo.id, repo.serverUrl])}
      repo={repo}
    />
  ) : null;
}
function Settings({ repo }: { repo: NonNullable<ReturnType<typeof details>> }) {
  const { t } = useTranslation();
  const dispatch = useAppDispatch();
  const store = useAppStore();
  const evidence = useAppSelector((state) => state.repositoryConnection);
  const [manual, setManual] = useState<{
    evidence: typeof evidence;
    result: "connected" | "problem" | "inProgress";
  }>();

  const blocked = useAppSelector(busySelector);
  const [panel, setPanel] = useState<"quick" | "settings" | "view" | null>(
    null
  );
  const [tab, setTab] = useState<(typeof tabs)[number]>("connection");
  const [draft, setDraft] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const { repositoryPath: path, serverUrl: url, isLocalOnly: local } = repo;
  const target = repositoryEndpoint(draft.trim());
  const safeUrl = url && repositoryEndpoint(url);
  const label = local
    ? t("repoSettings.local")
    : safeUrl
      ? new URL(safeUrl).host
      : t("repoSettings.unknown");
  const signal =
    manual && (manual.result === "inProgress" || manual.evidence === evidence)
      ? manual.result
      : evidence?.path === path && evidence.url === url
        ? evidence.request
          ? "inProgress"
          : (evidence.result ?? "unchecked")
        : "unchecked";
  const description = local ? label : t("repoSettings." + signal);
  const account = local
    ? repo.localIdentity
    : (repo.currentUser?.name ??
      (repo.isAuthless ? t("repoSettings.noLogin") : undefined));
  const open = () => {
    setTab("connection");
    setPanel("settings");
  };
  const active = () => {
    const state = store.getState();
    const current = lastLoadedRepositorySelector(state);
    return (
      current?.repositoryPath === path &&
      current.id === repo.id &&
      current.serverUrl === url &&
      !busySelector(state)
    );
  };
  const refresh = async () => {
    await dispatch(
      loreLoadRepository({
        path,
        forceCheckAuth: true,
        respectRouteExit: true,
        statusArgs: { scan: false, staged: true },
      })
    ).unwrap();
  };
  const check = async (server: string, change = false) => {
    if (busy) return;
    setBusy(true);
    setMessage(t("repoSettings.checking"));
    const record = (result: "connected" | "problem" | "inProgress") => {
      if (!change)
        setManual({ result, evidence: store.getState().repositoryConnection });
    };
    record("inProgress");
    let saved = false;
    try {
      const entries = await dispatch(
        loreRepositoryList({ serverUrl: server })
      ).unwrap();
      if (!entries.some((e) => e.id === repo.id)) {
        record("problem");
        setMessage(t("repoSettings.mismatch"));
        return;
      }
      if (!change) {
        record("connected");
        setMessage(t("repoSettings.verified"));
        return;
      }
      if (!active()) {
        setMessage(t("repoSettings.busy"));
        return;
      }
      saved = await window.api.changeRepositoryEndpoint(path, url, server);
      if (!saved) {
        setMessage("");
        return;
      }
      if (active()) await refresh();
      setMessage(t("repoSettings.reopen"));
    } catch {
      record("problem");
      setMessage(t(saved ? "repoSettings.reopen" : "repoSettings.failed"));
    } finally {
      setBusy(false);
    }
  };
  const field = (name: string, value?: string | null) => (
    <div css={{ minWidth: 0, display: "grid", gap: spacing(1) }}>
      <Text variant="uiSM" color="secondary">
        {name}
      </Text>
      <Text
        variant="uiMD"
        css={{ userSelect: "text", overflowWrap: "anywhere" }}
      >
        {value || t("repoSettings.unknown")}
      </Text>
    </div>
  );
  const info = (
    <>
      {field(t("repoSettings.server"), local ? label : safeUrl)}
      {field(t("repoSettings.account"), account)}
      <div css={row}>
        {url && safeUrl && !local && (
          <>
            <Button size="sm" disabled={busy} onClick={() => void check(url)}>
              {t("repoSettings.check")}
            </Button>
            <Button
              size="sm"
              disabled={busy}
              onClick={() =>
                void navigator.clipboard.writeText(url).then(
                  () => setMessage(t("repoSettings.copied")),
                  () => setMessage(t("repoSettings.copyFailed"))
                )
              }
            >
              {t("repoSettings.copy")}
            </Button>
          </>
        )}
      </div>
    </>
  );
  const status = message ? (
    <Text
      variant="uiSM"
      color="secondary"
      role="status"
      css={{ overflowWrap: "anywhere" }}
    >
      {message}
    </Text>
  ) : null;
  return (
    <>
      <Popover
        open={panel === "quick"}
        onOpenChange={(v) =>
          setPanel((old) => (v ? "quick" : old === "quick" ? null : old))
        }
        verticalOffset={4}
        wrapperCss={{ display: "flex", minWidth: 0 }}
        rootCss={{ left: "auto", right: 0 }}
        trigger={
          <button
            type="button"
            aria-label={t("repoSettings.connection")}
            aria-expanded={panel === "quick"}
            title={local ? label : label + " · " + description}
            css={{
              appearance: "none",
              background: "transparent",
              color: themeVars.color.foreground.secondary,
              border: 0,
              borderRadius: 6,
              cursor: "pointer",
              display: "inline-flex",
              gap: spacing(2),
              alignItems: "center",
              padding: spacing(2),
              minWidth: 0,
              ":hover, &[aria-expanded=true]": {
                background: themeVars.color.background.fill.transparent.hover,
                color: themeVars.color.foreground.primary,
              },
            }}
          >
            {!local && (
              <span
                role="img"
                aria-label={description}
                data-connection={signal}
                css={{
                  display: "inline-block",
                  flexShrink: 0,
                  width: 8,
                  height: 8,
                  borderRadius: "50%",
                  boxSizing: "border-box",
                  background:
                    signal === "connected"
                      ? themeVars.color.foreground.success
                      : signal === "problem"
                        ? themeVars.color.foreground.critical
                        : themeVars.color.foreground.secondary,
                  ...(signal === "inProgress" && {
                    width: 11,
                    height: 11,
                    background: "transparent",
                    border: "2px solid currentColor",
                    borderRightColor: "transparent",
                    animation: `${spin} 0.8s linear infinite`,
                  }),
                }}
              />
            )}
            <Text
              as="span"
              variant="uiSM"
              noWrap
              overflow="ellipsis"
              css={{
                color: "inherit",
                fontVariantNumeric: "tabular-nums",
                maxWidth: "min(24vw, 260px)",
              }}
            >
              {label}
            </Text>
          </button>
        }
      >
        <div css={{ ...stack, width: 280 }}>
          <Text variant="uiMDBold" noWrap overflow="ellipsis">
            {repo.repositoryName}
          </Text>
          {info}
          {status}
          <Button size="sm" onClick={open}>
            {t("repoSettings.title")}
          </Button>
        </div>
      </Popover>
      {panel === "settings" && (
        <EDSProvider themeClass={highDensityThemeClass}>
          <Modal
            isOpen
            width={800}
            aria-label={t("repoSettings.title")}
            onOpenChange={(value) => {
              if (!value && !busy) setPanel(null);
            }}
          >
            <ModalHeader
              title={
                <Text
                  as="span"
                  variant="headingMD"
                  css={{ textTransform: "none", letterSpacing: "normal" }}
                >
                  {t("repoSettings.title")}
                  <span
                    css={{
                      color: themeVars.color.foreground.secondary,
                      fontWeight: 400,
                    }}
                  >
                    {" "}
                    / {repo.repositoryName}
                  </span>
                </Text>
              }
              closeLabel={t("repoSettings.close")}
              close={() => {
                if (!busy) setPanel(null);
              }}
            />
            <ModalContent>
              <div
                css={{
                  display: "grid",
                  gridTemplateColumns: "168px minmax(0,1fr)",
                  gap: spacing(5),
                  minHeight: 330,
                  paddingBottom: spacing(4),
                }}
              >
                <div
                  css={{
                    ...stack,
                    gap: spacing(1),
                    borderRight: "1px solid " + themeVars.color.border.subtle,
                    paddingRight: spacing(3),
                  }}
                >
                  {tabs.map((key) => (
                    <button
                      type="button"
                      key={key}
                      aria-pressed={tab === key}
                      onClick={() => setTab(key)}
                      css={{
                        border: 0,
                        borderRadius: 6,
                        background:
                          tab === key
                            ? themeVars.color.background.fill.subtle.hover
                            : "transparent",
                        cursor: "pointer",
                        textAlign: "left",
                        padding: spacing(2, 3),
                        ":hover": {
                          background:
                            themeVars.color.background.fill.subtle.hover,
                        },
                      }}
                    >
                      <Text
                        variant={tab === key ? "uiMDBold" : "uiMD"}
                        color={tab === key ? "primary" : "secondary"}
                      >
                        {t("repoSettings." + key)}
                      </Text>
                    </button>
                  ))}
                </div>
                <div css={{ ...stack, gap: spacing(4) }}>
                  <Text variant="uiMDBold">{t("repoSettings." + tab)}</Text>
                  {tab === "connection" && (
                    <>
                      {info}
                      <div
                        css={{
                          borderTop:
                            "1px solid " + themeVars.color.border.subtle,
                          paddingTop: spacing(4),
                        }}
                      >
                        <TextField
                          label={t("repoSettings.newServer")}
                          placeholder="lores://nas.example.com:41337"
                          size="sm"
                          value={draft}
                          onChange={(value) => {
                            setDraft(value);
                            setMessage("");
                          }}
                          inputProps={{ disabled: busy }}
                          error={
                            draft && !target
                              ? t("repoSettings.invalid")
                              : undefined
                          }
                          helperText={t("repoSettings.help")}
                        />
                      </div>
                      <div css={row}>
                        <Button
                          size="sm"
                          disabled={
                            busy ||
                            blocked ||
                            !target ||
                            target === url ||
                            !repo.id
                          }
                          onClick={() => target && void check(target, true)}
                        >
                          {t("repoSettings.change")}
                        </Button>
                        {blocked && <span>{t("repoSettings.busy")}</span>}
                      </div>
                    </>
                  )}
                  {tab === "access" && (
                    <>
                      {field(t("repoSettings.account"), account)}
                      {field(
                        t("repoSettings.permissions"),
                        t(
                          local
                            ? "repoSettings.personal"
                            : "repoSettings.noPermissions"
                        )
                      )}
                      <div css={row}>
                        <Button
                          disabled={busy || blocked}
                          size="sm"
                          onClick={async () => {
                            setBusy(true);
                            try {
                              await refresh();
                              setMessage(t("repoSettings.refreshed"));
                            } catch {
                              setMessage(t("repoSettings.failed"));
                            } finally {
                              setBusy(false);
                            }
                          }}
                        >
                          {t("repoSettings.refresh")}
                        </Button>
                      </div>
                    </>
                  )}
                  {tab === "workspace" && (
                    <>
                      {field(t("repoSettings.folder"), path)}
                      {field(t("repoSettings.id"), repo.id)}
                      {field(t("repoSettings.branch"), repo.defaultBranchName)}
                      <div css={row}>
                        <Button
                          size="sm"
                          disabled={busy}
                          onClick={() => setPanel("view")}
                        >
                          {t("viewPill.editView")}
                        </Button>
                      </div>
                    </>
                  )}
                  {status}
                </div>
              </div>
            </ModalContent>
          </Modal>
        </EDSProvider>
      )}
      {panel === "view" && (
        <RepositoryViewModalConnected
          isOpen
          onClose={() => setPanel("settings")}
        />
      )}
    </>
  );
}
