// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import { Button, themeVars } from "@epicgames/eds-react";
import { LoreFileAction } from "@lore-vcs/sdk/types/enums";
import {
  listRevisionChanges,
  revisionSides,
  loadRevisionPatch,
} from "@renderer/state/actions/revisionChanges";
import { useAppSelector } from "@renderer/state/hooks";
import {
  lastLoadedRepositoryRepositoryPathSelector,
  lastLoadedRepositoryStatusRevisionSelector,
  lastLoadedRepositoryServerUrlSelector,
} from "@renderer/state/selectors/lastLoadedRepositorySelector";
import { spacing } from "@renderer/theme/spacing";
import { getFormattedDate } from "@renderer/utils/getFormattedDate";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Virtualizer } from "virtua";

import { RevisionDescription } from "./RevisionHistoryItem";
import { SplitComparison } from "../SplitComparison";

import type { LoreRevisionHistoryEntryEventData } from "@lore-vcs/sdk/types/events";
import type {
  ChangedFile,
  RevisionComparison,
} from "@renderer/state/actions/revisionChanges";
import type { RevisionHistoryMetadataResolved } from "@renderer/state/selectors/lastLoadedRepositoryRevisionsSelector";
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
  const [sides, setSides] =
    useState<Awaited<ReturnType<typeof revisionSides>>>();
  const [lines, setLines] = useState<string[] | null>();
  useEffect(() => {
    const controller = new AbortController();
    revisionSides(request, file, controller.signal)
      .catch(() => null)
      .then(async (result) => {
        controller.signal.throwIfAborted();
        if (result) {
          setSides(result);
          return "";
        }
        return loadRevisionPatch(request, file, controller.signal);
      })
      .then((value) => {
        if (!controller.signal.aborted)
          setLines(value ? value.split(/\r?\n/) : []);
      })
      .catch(() => {
        if (!controller.signal.aborted) setLines(null);
      });
    return () => controller.abort();
  }, [request, file]);
  if (sides)
    return (
      <SplitComparison
        lines={sides.lines}
        base={sides.base}
        target={sides.target}
        left={request.parent?.slice(0, 9) || t("compare.base")}
        right={request.revision.slice(0, 9)}
      />
    );
  if (lines === undefined)
    return <span role="status">{t("revisions.loadingChanges")}</span>;
  if (lines === null)
    return <span role="alert">{t("revisions.readError")}</span>;
  if (!lines.length) return <span>{t("revisions.noPatch")}</span>;
  const firstHunk = lines.findIndex((line) =>
    /^@@ -\d+(,\d+)? \+\d+(,\d+)? @@/.test(line)
  );
  if (firstHunk >= 0) {
    const patch: string[] = [];
    for (const line of lines.slice(firstHunk)) {
      if (line.startsWith("\\ No newline") && patch.length)
        patch[patch.length - 1] += " ⏎∅";
      else if (/^(?:@@ |[ +-])/.test(line)) patch.push(line);
    }
    return (
      <SplitComparison
        lines={patch}
        base={t("compare.patch")}
        target={t("compare.patch")}
        left={request.parent?.slice(0, 9) || t("compare.base")}
        right={request.revision.slice(0, 9)}
      />
    );
  }
  return (
    <pre
      css={{
        margin: 0,
        overflow: "auto",
        height: "100%",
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
  const [choice, setSelected] = useState<ChangedFile | null>();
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
            gridTemplateColumns: "minmax(0,1fr)",
            background: neutral[100],
            borderRadius: 8,
            marginTop: spacing(1),
            overflow: "hidden",
          }}
        >
          <div
            css={{ maxHeight: "53vh", overflow: "auto", padding: spacing(1) }}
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
          {choice && selected && (
            <div
              css={{
                position: "absolute",
                gridColumn: "1 / 2",
                inset: 0,
                background: neutral[100],
                display: "flex",
                flexDirection: "column",
                zIndex: 2,
              }}
            >
              <div
                css={{
                  display: "flex",
                  alignItems: "center",
                  gap: 12,
                  padding: 8,
                  borderBottom: "1px solid " + neutral[300],
                }}
              >
                <Button variant="ghost" onClick={() => setSelected(null)}>
                  ← {t("history.back")}
                </Button>
                <span
                  title={selected.path}
                  css={{
                    flex: 1,
                    minWidth: 0,
                    overflow: "hidden",
                    whiteSpace: "nowrap",
                    textOverflow: "ellipsis",
                    userSelect: "text",
                  }}
                >
                  {selected.path}
                </span>
              </div>
              <div css={{ flex: 1, minHeight: 0, overflow: "auto" }}>
                <Patch key={selected.path} request={request} file={selected} />
              </div>
            </div>
          )}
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
  revision: LoreRevisionHistoryEntryEventData & {
    metadata: RevisionHistoryMetadataResolved;
  };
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
    <>
      <header
        css={{
          display: "grid",
          gap: 8,
          paddingBottom: 14,
          overflowWrap: "anywhere",
          userSelect: "text",
          borderBottom: "1px solid " + neutral[300],
        }}
      >
        <code title={hash} css={{ color: foreground.accent }}>
          #{revision.revisionNumber} · {hash.slice(0, 12)}
        </code>
        <span>{getFormattedDate(revision.metadata.timestamp)}</span>
        <strong css={{ fontSize: 15 }}>{revision.metadata.title}</strong>
        <span>
          {revision.metadata["merged-by-username"] ||
            revision.metadata["created-by-username"] ||
            revision.metadata["committed-by-username"] ||
            revision.metadata["created-by"]}
        </span>
        {revision.metadata.message && (
          <div
            css={{
              maxHeight: "20vh",
              overflow: "auto",
            }}
          >
            <RevisionDescription message={revision.metadata.message} />
          </div>
        )}
      </header>
      <Changes
        filePath={filePath}
        key={JSON.stringify([repository, hash, filePath])}
        request={request}
      />
    </>
  );
}
