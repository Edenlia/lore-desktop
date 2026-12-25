// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import { LoreFileAction } from "@lore-vcs/sdk/types/enums";
import { readSide, compareText } from "@renderer/state/actions/revisionChanges";
import { useAppSelector } from "@renderer/state/hooks";
import {
  lastLoadedRepositoryStatusRevisionSelector,
  lastLoadedRepositoryServerUrlSelector,
  lastLoadedRepositoryRepositoryPathSelector,
} from "@renderer/state/selectors/lastLoadedRepositorySelector";
import { previewSnapshot } from "@renderer/utils/previewText";
import { useState, useEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";

import { SplitComparison } from "./SplitComparison";

import type { FilesTreeFile } from "@renderer/state/selectors/lastLoadedRepositoryFileTreeSelectedFileSelector";

export function WorkingComparison({
  file,
  action,
  path,
}: {
  file: FilesTreeFile;
  action?: LoreFileAction;
  path: string;
}) {
  const { t } = useTranslation();
  const repositoryPath = useAppSelector(
    lastLoadedRepositoryRepositoryPathSelector
  );
  const remoteUrl = useAppSelector(lastLoadedRepositoryServerUrlSelector);
  const repository = useAppSelector(
    lastLoadedRepositoryStatusRevisionSelector
  )?.repository;
  const revision = file.revision;
  const [base, setBase] = useState<Awaited<ReturnType<typeof readSide>>>();
  const local = useMemo(
    () =>
      file.content && action !== LoreFileAction.DELETE
        ? previewSnapshot(file.content)
        : null,
    [file.content, action]
  );
  useEffect(() => {
    if (
      action === LoreFileAction.ADD ||
      !repositoryPath ||
      !repository ||
      !revision
    ) {
      setBase(null);
      return;
    }
    const controller = new AbortController();
    readSide(
      {
        repositoryPath,
        repository,
        revision,
        remoteUrl: remoteUrl ?? undefined,
      },
      path,
      controller.signal
    )
      .catch(() => null)
      .then((snapshot) => {
        if (!controller.signal.aborted) setBase(snapshot);
      });
    return () => controller.abort();
  }, [action, repositoryPath, repository, revision, remoteUrl, path]);
  const lines = useMemo(() => {
    if (!base || !local) return file.rows;
    const normalize = (value: string) => value.replace(/\r\n?/g, "\n");
    if (normalize(base.text) === normalize(local.text))
      return file.rows
        .filter((row) => row.kind === "line")
        .map((row) => ({ ...row, isInsert: false }));
    if (
      !file.rows.some(
        (row) => row.kind === "deleted" || (row.kind === "line" && row.isInsert)
      )
    )
      return compareText(base.text, local.text) ?? file.rows;
    return file.rows;
  }, [base, local, file.rows]);
  return (
    <SplitComparison
      lines={lines}
      left={t("compare.base")}
      right={t("compare.local")}
      base={
        action === LoreFileAction.ADD
          ? "—"
          : base === null
            ? t("compare.unavailable")
            : base?.format
      }
      target={local?.format}
    />
  );
}
