// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import {
  Button,
  CogIcon,
  EDSProvider,
  highDensityThemeClass,
  IconButton,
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
import { selectRemoteServers } from "@renderer/state/selectors/remoteServersSelector";
import { repositoryWriteInFlightSelector } from "@renderer/state/selectors/repositoryWriteInFlightSelector";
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
const row = {
  display: "flex",
  gap: 8,
  alignItems: "center",
  flexWrap: "wrap" as const,
};
const stack = { display: "grid", gap: 14, minWidth: 0, alignContent: "start" };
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
  const servers = useAppSelector(selectRemoteServers);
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
    : (servers.find((s) => s.url === url)?.name ??
      safeUrl?.replace(/^\w+:\/\//, "") ??
      t("repoSettings.unknown"));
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
    let saved = false;
    try {
      const entries = await dispatch(
        loreRepositoryList({ serverUrl: server })
      ).unwrap();
      if (!entries.some((e) => e.id === repo.id)) {
        setMessage(t("repoSettings.mismatch"));
        return;
      }
      if (!change) {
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
      setMessage(t(saved ? "repoSettings.reopen" : "repoSettings.failed"));
    } finally {
      setBusy(false);
    }
  };
  const field = (name: string, value?: string | null) => (
    <div css={{ minWidth: 0, display: "grid", gap: 3 }}>
      <span css={{ color: themeVars.color.foreground.secondary, fontSize: 12 }}>
        {name}
      </span>
      <span css={{ userSelect: "text", overflowWrap: "anywhere" }}>
        {value || t("repoSettings.unknown")}
      </span>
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
    <div role="status" css={{ overflowWrap: "anywhere", lineHeight: 1.5 }}>
      {message}
    </div>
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
        trigger={
          <Button
            size="sm"
            variant="ghost"
            aria-label={t("repoSettings.connection")}
            title={safeUrl ?? label}
          >
            <span
              css={{
                display: "block",
                maxWidth: 135,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              {label} ▾
            </span>
          </Button>
        }
      >
        <div css={{ ...stack, width: 290 }}>
          <strong>{repo.repositoryName}</strong>
          {info}
          {status}
          <Button size="sm" onClick={open}>
            {t("repoSettings.title")}
          </Button>
        </div>
      </Popover>
      <IconButton
        icon={<CogIcon />}
        size="sm"
        variant="ghost"
        aria-label={t("repoSettings.title")}
        title={t("repoSettings.title")}
        onClick={open}
      />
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
              eyebrow={t("repoSettings.title") + "  /  " + repo.repositoryName}
              closeLabel={t("repoSettings.close")}
              close={() => {
                if (!busy) setPanel(null);
              }}
            />
            <ModalContent>
              <div
                css={{
                  display: "grid",
                  gridTemplateColumns: "155px minmax(0,1fr)",
                  gap: 22,
                  minHeight: 330,
                  paddingBottom: 18,
                }}
              >
                <div
                  css={{
                    ...stack,
                    gap: 6,
                    borderRight: "1px solid " + themeVars.color.border.subtle,
                    paddingRight: 14,
                  }}
                >
                  {tabs.map((key) => (
                    <Button
                      key={key}
                      size="sm"
                      variant={tab === key ? "solid" : "ghost"}
                      aria-pressed={tab === key}
                      onClick={() => setTab(key)}
                    >
                      {t("repoSettings." + key)}
                    </Button>
                  ))}
                </div>
                <div css={stack}>
                  <strong css={{ fontSize: 16 }}>
                    {t("repoSettings." + tab)}
                  </strong>
                  {tab === "connection" && (
                    <>
                      {info}
                      <div
                        css={{
                          borderTop:
                            "1px solid " + themeVars.color.border.subtle,
                          paddingTop: 14,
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
