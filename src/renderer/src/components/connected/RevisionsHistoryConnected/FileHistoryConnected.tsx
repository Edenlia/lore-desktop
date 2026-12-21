// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import { Button } from "@epicgames/eds-react";
import { readFileHistory } from "@renderer/state/actions/revisionFileHistory";
import { useAppSelector } from "@renderer/state/hooks";
import {
  lastLoadedRepositoryIdSelector,
  lastLoadedRepositoryRepositoryPathSelector,
  lastLoadedRepositoryLocalBranchesSelector,
  lastLoadedRepositoryRemoteBranchesSelector,
  lastLoadedRepositoryUsersSelector,
} from "@renderer/state/selectors/lastLoadedRepositorySelector";
import { revisionsHistorySelectedBranchIdSelector } from "@renderer/state/selectors/revisionsHistorySelectedBranchIdSelector";
import { spacing } from "@renderer/theme/spacing";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import { RevisionsHistoryConnected } from "./RevisionsHistoryConnected";

import type { FileRevision } from "@renderer/state/actions/revisionFileHistory";

export function FileHistoryConnected({
  path,
  scrollElement,
}: {
  path: string;
  scrollElement: HTMLDivElement | null;
}) {
  const repositoryPath = useAppSelector(
    lastLoadedRepositoryRepositoryPathSelector
  );
  const repositoryId = useAppSelector(lastLoadedRepositoryIdSelector);
  const branch = useAppSelector(revisionsHistorySelectedBranchIdSelector);
  const tip = useAppSelector(
    (state) =>
      branch &&
      (lastLoadedRepositoryLocalBranchesSelector(state)?.[branch]?.latest ??
        lastLoadedRepositoryRemoteBranchesSelector(state)?.[branch]?.latest)
  );
  if (!repositoryId || !repositoryPath || !branch) return null;
  return (
    <FileHistory
      key={JSON.stringify([repositoryPath, branch, tip, path])}
      {...{ repositoryPath, repositoryId, branch, path, scrollElement }}
    />
  );
}

function FileHistory({
  repositoryPath,
  repositoryId,
  branch,
  path,
  scrollElement,
}: {
  repositoryPath: string;
  repositoryId: string;
  branch: string;
  path: string;
  scrollElement: HTMLDivElement | null;
}) {
  const { t } = useTranslation();
  const users = useAppSelector(lastLoadedRepositoryUsersSelector);
  const [rows, setRows] = useState<FileRevision[]>([]);
  const [cursor, setCursor] = useState<{ path: string; revision?: string }>({
    path,
  });
  const [next, setNext] = useState<FileRevision>();
  const [status, setStatus] = useState<"loading" | "ready" | "error">(
    "loading"
  );
  useEffect(() => {
    const controller = new AbortController();
    readFileHistory(
      repositoryPath,
      repositoryId,
      branch,
      cursor,
      controller.signal
    )
      .then((page) => {
        if (controller.signal.aborted) return;
        setRows((previous) => [...previous, ...page.entries]);
        setNext(page.next);
        setStatus("ready");
      })
      .catch(() => {
        if (!controller.signal.aborted) setStatus("error");
      });
    return () => controller.abort();
  }, [repositoryPath, repositoryId, branch, cursor]);
  const revisions = useMemo(
    () =>
      rows.map((row) => {
        const metadata = { ...row.metadata };
        for (const key of [
          "created-by",
          "committed-by",
          "merged-by",
          "reviewed-by",
        ] as const) {
          metadata[`${key}-username`] = users?.[metadata[key]]?.name;
        }
        return { ...row, metadata };
      }),
    [rows, users]
  );
  return (
    <>
      {revisions.length > 0 && (
        <RevisionsHistoryConnected
          scrollElement={scrollElement}
          fileRevisions={revisions}
        />
      )}
      <div css={{ padding: spacing(2), textAlign: "center" }}>
        {status === "loading" && (
          <span role="status">{t("revisions.loading")}</span>
        )}
        {status === "error" && (
          <span role="alert">{t("revisions.historyError")}</span>
        )}
        {status === "ready" && !rows.length && t("revisions.noHistory")}
        {status !== "loading" && (next || status === "error") && (
          <Button
            variant="ghost"
            onClick={() => {
              setStatus("loading");
              setCursor({ ...(next ?? cursor) });
            }}
          >
            {status === "error" ? t("revisions.retry") : t("revisions.more")}
          </Button>
        )}
      </div>
    </>
  );
}
