// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import { themeVars } from "@epicgames/eds-react";
import { LoreFileAction } from "@lore-vcs/sdk/types/enums";
import {
  listRevisionChanges,
  loadRevisionPatch,
} from "@renderer/state/actions/revisionChanges";
import { useAppSelector } from "@renderer/state/hooks";
import {
  lastLoadedRepositoryRepositoryPathSelector,
  lastLoadedRepositoryStatusRevisionSelector,
  lastLoadedRepositoryServerUrlSelector,
} from "@renderer/state/selectors/lastLoadedRepositorySelector";
import { spacing } from "@renderer/theme/spacing";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Virtualizer } from "virtua";

import type { LoreRevisionHistoryEntryEventData } from "@lore-vcs/sdk/types/events";
import type {
  ChangedFile,
  RevisionComparison,
} from "@renderer/state/actions/revisionChanges";
import type { VirtualizerHandle } from "virtua";

const labels = {
  [LoreFileAction.ADD]: "revisions.added",
  [LoreFileAction.KEEP]: "revisions.modified",
  [LoreFileAction.DELETE]: "revisions.deleted",
  [LoreFileAction.MOVE]: "revisions.renamed",
  [LoreFileAction.COPY]: "revisions.copied",
} as const;
const { foreground, neutral } = themeVars.color;

function Patch({
  request,
  file,
}: {
  request: RevisionComparison;
  file: ChangedFile;
}) {
  const { t } = useTranslation();
  const [lines, setLines] = useState<string[] | null>();
  useEffect(() => {
    const controller = new AbortController();
    loadRevisionPatch(request, file, controller.signal)
      .then((value) => {
        if (!controller.signal.aborted)
          setLines(value ? value.split(/\r?\n/) : []);
      })
      .catch(() => {
        if (!controller.signal.aborted) setLines(null);
      });
    return () => controller.abort();
  }, [request, file]);
  if (lines === undefined)
    return <span role="status">{t("revisions.loadingChanges")}</span>;
  if (lines === null)
    return <span role="alert">{t("revisions.readError")}</span>;
  if (!lines.length) return <span>{t("revisions.noPatch")}</span>;
  return (
    <pre
      css={{
        margin: 0,
        overflow: "auto",
        maxHeight: "36vh",
        lineHeight: "22px",
        userSelect: "text",
      }}
    >
      <Virtualizer data={lines} itemSize={22}>
        {(line, index) => {
          const added = line.startsWith("+") && index > 1;
          const removed = line.startsWith("-") && index > 1;
          return (
            <div
              key={index}
              css={{
                padding: spacing(0, 1),
                color: added
                  ? foreground.success
                  : removed
                    ? foreground.critical
                    : line.startsWith("@@")
                      ? foreground.accent
                      : undefined,
                background: added
                  ? "rgba(40,180,90,.11)"
                  : removed
                    ? "rgba(240,70,70,.11)"
                    : undefined,
              }}
            >
              {line || " "}
            </div>
          );
        }}
      </Virtualizer>
    </pre>
  );
}

function Changes({
  request,
  filePath,
}: {
  request: RevisionComparison;
  filePath?: string;
}) {
  const { t } = useTranslation();
  const [files, setFiles] = useState<ChangedFile[] | null>();
  const [choice, setSelected] = useState<ChangedFile>();
  useEffect(() => {
    const controller = new AbortController();
    listRevisionChanges(request, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) setFiles(result);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFiles(null);
      });
    return () => controller.abort();
  }, [request]);
  const fileList = useRef<VirtualizerHandle>(null);
  const match = useMemo(
    () =>
      filePath && files
        ? files.findIndex((file) => file.path === filePath)
        : -1,
    [files, filePath]
  );
  useEffect(() => {
    if (match >= 0)
      fileList.current?.scrollToIndex(match, { align: "nearest" });
  }, [match]);
  if (files === undefined)
    return <div role="status">{t("revisions.loadingChanges")}</div>;
  if (files === null) return <div role="alert">{t("revisions.readError")}</div>;
  const selected = choice ?? files[match];
  return (
    <section css={{ fontSize: 13, padding: spacing(1, 0) }}>
      <strong>{t("revisions.changes", { count: files.length })}</strong>
      {files.length > 0 && (
        <div
          css={{
            display: "grid",
            gridTemplateColumns: "minmax(180px,32%) minmax(0,1fr)",
            background: neutral[100],
            borderRadius: 8,
            marginTop: spacing(1),
            overflow: "hidden",
          }}
        >
          <div
            css={{ maxHeight: "38vh", overflow: "auto", padding: spacing(1) }}
          >
            <Virtualizer ref={fileList} data={files}>
              {(file) => (
                <button
                  key={file.path}
                  type="button"
                  aria-pressed={selected === file}
                  onClick={() => setSelected(file)}
                  css={{
                    display: "flex",
                    gap: spacing(1),
                    alignItems: "baseline",
                    width: "100%",
                    cursor: "pointer",
                    font: "inherit",
                    color: "inherit",
                    textAlign: "left",
                    border: 0,
                    borderRadius: 5,
                    padding: spacing(1),
                    background:
                      selected === file ? neutral[400] : "transparent",
                    "&:hover": { background: neutral[300] },
                  }}
                >
                  <span
                    css={{
                      fontSize: 11,
                      minWidth: 66,
                      color:
                        file.action === LoreFileAction.ADD
                          ? foreground.success
                          : file.action === LoreFileAction.DELETE
                            ? foreground.critical
                            : foreground.accent,
                    }}
                  >
                    {t(labels[file.action])}
                  </span>
                  <span css={{ overflowWrap: "anywhere" }}>
                    {file.fromPath && file.fromPath + " → "}
                    {file.path}
                  </span>
                </button>
              )}
            </Virtualizer>
          </div>
          <div
            css={{
              minHeight: 132,
              maxHeight: "38vh",
              overflow: "auto",
              borderLeft: "1px solid " + neutral[300],
              padding: spacing(1),
            }}
          >
            {selected ? (
              <Patch key={selected.path} request={request} file={selected} />
            ) : (
              t("revisions.chooseFile")
            )}
          </div>
        </div>
      )}
    </section>
  );
}

export function RevisionDetails({
  revision,
  filePath,
}: {
  filePath?: string;
  revision: LoreRevisionHistoryEntryEventData;
}) {
  const repositoryPath = useAppSelector(
    lastLoadedRepositoryRepositoryPathSelector
  );
  const repository = useAppSelector(
    lastLoadedRepositoryStatusRevisionSelector
  )?.repository;
  const remoteUrl = useAppSelector(lastLoadedRepositoryServerUrlSelector);
  const {
    revision: hash,
    parent: [parent],
  } = revision;
  const request = useMemo(
    () => ({
      repositoryPath: repositoryPath ?? "",
      repository: repository ?? "",
      remoteUrl: remoteUrl ?? undefined,
      revision: hash,
      parent,
    }),
    [repositoryPath, repository, remoteUrl, hash, parent]
  );
  if (!repositoryPath || !repository) return null;
  return (
    <Changes filePath={filePath} key={repository + hash} request={request} />
  );
}
