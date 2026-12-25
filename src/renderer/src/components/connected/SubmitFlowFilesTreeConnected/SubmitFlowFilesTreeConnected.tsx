// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { Link } from "@epicgames/eds-react";
import { useResizable } from "@renderer/hooks/useResizable";
import { filesTreeListStagedDirectories } from "@renderer/state/actions/filesTreeListStagedDirectories";
import { useAppDispatch, useAppSelector } from "@renderer/state/hooks";
import { fileTreeSelectedPathSelector } from "@renderer/state/selectors/fileTreeSelectedPathSelector";
import {
  lastLoadedRepositoryChangesFileTreeSelector,
  selectStatusTree,
} from "@renderer/state/selectors/lastLoadedRepositoryChangesFileTreeSelector";
import {
  lastLoadedRepositoryIdSelector,
  lastLoadedRepositoryRevisionLocalSelector,
  lastLoadedRepositoryRepositoryPathSelector,
} from "@renderer/state/selectors/lastLoadedRepositorySelector";
import { selectLastLoadedRepositoryStatusFileIndexes } from "@renderer/state/selectors/lastLoadedRepositoryStatusFileIndexesSelector";
import { selectMissingStagedDirectories } from "@renderer/state/selectors/missingStagedDirectoriesSelector";
import {
  addAlertBanner,
  removeAlertBanner,
} from "@renderer/state/slices/alertBannersSlice";
import {
  dropDirectoryListings,
  setDirectoryListings,
} from "@renderer/state/slices/filesTreeSlice";
import { setOptimisticStagingBulk } from "@renderer/state/slices/submitFlowSlice";
import { resizeHandleStyle } from "@renderer/theme/styles";
import i18nInstance from "@renderer/utils/i18n";
import {
  readStagingLocks,
  writeStagingLocks,
} from "@renderer/utils/stagingLocks";
import { buildSubmitFlowUrl } from "@renderer/utils/urlHelpers";
import { createElement, useCallback, useState, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "react-redux";
import { push } from "redux-first-history";

import { groupChanges } from "./changeGroups";
import { ChangePane, type PaneSelection } from "./ChangePane";

import type { LinkProps } from "@epicgames/eds-react";
import type { AppDispatch, RootState } from "@renderer/state/store";
import type { FsNode } from "@shared/fs";
import type { MouseEvent, ReactElement } from "react";

// Survives unmount: this component suspends by throwing, so the mount that
// starts the load is not the one that finishes it — clearing on unmount re-armed
// the guard and reloaded every directory again. Keyed so a real repository or
// revision change still reloads. Module scope assumes a single mounted submit
// tree; tests reset it via __resetSubmitFlowLoadGuardForTests.
let loadedKey: string | null = null;
// The missing-directory set the last load settled on. The key alone can't
// tell whether the tree is complete (new folders, a bucket refilled by the
// File Browser), and the set can't be required empty because unresolvable
// directories never leave it — so the guard re-arms when it changes.
let settledMissing: string | null = null;
let inFlightLoad: Promise<void> | null = null;

// A directory can vanish between the watcher event that named it and the read,
// which a second attempt usually resolves. Past this budget the failure is
// persistent, and since the guard re-arms on every render an unbounded retry
// would pin the renderer — so the result is accepted, reported, and left
// retryable by the user (see the banner's link below). Applies to partial and
// total failure alike.
const MAX_LOAD_ATTEMPTS = 2;
let attemptedKey: string | null = null;
let attempts = 0;
// The banner is keyed to the failed load, so a later successful load under a
// new key must clear it or it keeps describing a tree no longer shown.
let reportedAlertId: string | null = null;

export function __resetSubmitFlowLoadGuardForTests(): void {
  loadedKey = null;
  settledMissing = null;
  inFlightLoad = null;
  attemptedKey = null;
  attempts = 0;
  reportedAlertId = null;
}

function clearReportedFailure(dispatch: AppDispatch): void {
  if (reportedAlertId === null) return;
  dispatch(removeAlertBanner(reportedAlertId));
  reportedAlertId = null;
}

function settle(loadKey: string, missing: string): void {
  loadedKey = loadKey;
  settledMissing = missing;
}

function reportLoadFailure(
  dispatch: AppDispatch,
  loadKey: string,
  hashId: string,
  message: string
): void {
  const alertId = `staged-directories-incomplete:${loadKey}`;
  if (reportedAlertId !== alertId) clearReportedFailure(dispatch);
  reportedAlertId = alertId;
  dispatch(
    addAlertBanner({
      // Stable id keyed to the load so repeated failures don't stack.
      id: alertId,
      status: "warning",
      message,
      // The automatic budget is spent, so without this the tree stays
      // gapped until revisionLocal moves. Dropping the bucket forces a full
      // re-list and the store change re-renders the guard.
      link: createElement(
        Link,
        {
          onClick: (event: MouseEvent) => {
            event.preventDefault();
            clearReportedFailure(dispatch);
            attemptedKey = null;
            loadedKey = null;
            settledMissing = null;
            dispatch(dropDirectoryListings({ hashId }));
          },
        },
        i18nInstance.t("submit.filesTree.incomplete.retry")
      ) as ReactElement<LinkProps>,
    })
  );
}

function beginLoad(
  dispatch: AppDispatch,
  loadKey: string,
  hashId: string
): Promise<void> {
  if (attemptedKey !== loadKey) {
    attemptedKey = loadKey;
    attempts = 0;
  }
  attempts++;

  return dispatch(filesTreeListStagedDirectories())
    .unwrap()
    .then(
      ({ failedPaths, stillMissing }) => {
        inFlightLoad = null;

        // A partial load is not a loaded tree here: the user stages and commits
        // against what this renders, so a silently missing directory is a wrong
        // answer, not a degraded one. Unsetting the key re-arms the guard.
        if (failedPaths.length === 0) {
          attempts = 0;
          settle(loadKey, stillMissing.join("\n"));
          clearReportedFailure(dispatch);
          return;
        }
        if (attempts < MAX_LOAD_ATTEMPTS) {
          loadedKey = null;
          return;
        }

        settle(loadKey, stillMissing.join("\n"));
        reportLoadFailure(
          dispatch,
          loadKey,
          hashId,
          i18nInstance.t("submit.filesTree.incomplete", {
            count: failedPaths.length,
          })
        );
      },
      (error: unknown) => {
        // Clear so a retry is possible; leaving it set would suspend forever.
        inFlightLoad = null;
        if (attempts < MAX_LOAD_ATTEMPTS) throw error;

        console.error("[submitFlow] staged directories failed to load", error);
        // Seed the bucket so the retry link has one to drop to trigger a
        // re-render, then settle on what is missing after seeding.
        dispatch(setDirectoryListings({ hashId, listings: [] }));
        settle(
          loadKey,
          dispatch((_, getState) =>
            selectMissingStagedDirectories(getState()).join("\n")
          )
        );
        reportLoadFailure(
          dispatch,
          loadKey,
          hashId,
          i18nInstance.t("submit.filesTree.loadFailed")
        );
      }
    );
}

export interface ISubmitFlowFilesTreeConnectedProps {
  flat?: boolean;
}

export const SubmitFlowFilesTreeConnected = ({
  flat = false,
}: ISubmitFlowFilesTreeConnectedProps) => {
  const dispatch = useAppDispatch();
  const repositoryId = useAppSelector(lastLoadedRepositoryIdSelector);
  const root = useAppSelector(lastLoadedRepositoryRepositoryPathSelector) ?? "";
  const revisionLocal = useAppSelector(
    lastLoadedRepositoryRevisionLocalSelector
  );
  // Observes the tree itself, not just the key: resetFilesTree() on a repo
  // round-trip, the File Browser refilling the bucket with only "/", and
  // folders created between visits all leave revisionLocal matched.
  const missing = useAppSelector((state) =>
    selectStatusTree(state)
      ? null
      : selectMissingStagedDirectories(state).join("\n")
  );

  // revisionLocal, not revision: listings are stored under
  // statusRevision.revisionLocal and the tree reads the same bucket. A local
  // commit or sync advances revisionLocal while revision can stay put, which
  // would leave this key matched and the tree pointed at an empty bucket.
  const loadKey = `${repositoryId ?? ""}:${revisionLocal ?? ""}`;
  if (
    missing !== null &&
    (loadedKey !== loadKey || settledMissing !== missing)
  ) {
    inFlightLoad ??= beginLoad(dispatch, loadKey, revisionLocal ?? "");
    throw inFlightLoad;
  }

  return <ChangeGroups key={root} root={root} flat={flat} />;
};

function ChangeGroups({ root, flat }: { root: string; flat: boolean }) {
  const dispatch = useAppDispatch();
  const store = useStore<RootState>();
  const { t } = useTranslation();
  const repositoryId = useAppSelector(lastLoadedRepositoryIdSelector);
  const tree = useAppSelector(lastLoadedRepositoryChangesFileTreeSelector);
  const indexes = useAppSelector(selectLastLoadedRepositoryStatusFileIndexes);
  const isCommitting = useAppSelector((state) => state.revisions.isCommitting);
  const preview = useAppSelector(fileTreeSelectedPathSelector);
  const groups = useMemo(
    () => groupChanges(tree, indexes?.stagedPathsSet ?? new Set(), flat),
    [tree, indexes, flat]
  );
  const [locked, setLocked] = useState(() => readStagingLocks(root));
  const [picked, setPicked] = useState<PaneSelection | null>(null);
  const [dropTarget, setDropTarget] = useState<boolean | null>(null);
  const { targetRef, handleProps } = useResizable({
    axis: "vertical",
    edge: "end",
    min: 65,
  });

  const selection = useMemo(() => {
    const path = preview?.slice(1);
    if (!picked)
      return {
        pending: !!path && groups.pending.paths.has(path),
        paths: new Set(path ? [path] : []),
        anchor: path || null,
      };
    const allowed = picked.pending
      ? groups.pending.paths
      : groups.changes.paths;
    return {
      ...picked,
      paths: new Set(Array.from(picked.paths).filter((p) => allowed.has(p))),
    };
  }, [picked, preview, groups]);

  const onPreview = useCallback(
    (node: FsNode) => {
      if (
        repositoryId &&
        node.type !== "directory" &&
        fileTreeSelectedPathSelector(store.getState()) !==
          "/" + node.relativePath
      )
        dispatch(push(buildSubmitFlowUrl(repositoryId, node.relativePath)));
    },
    [dispatch, store, repositoryId]
  );

  const onLock = useCallback(
    (paths: ReadonlySet<string>, lock: boolean) => {
      if (store.getState().revisions.isCommitting) return;
      const next = new Set(locked);
      for (const path of paths) {
        if (lock) next.add(path);
        else next.delete(path);
      }
      writeStagingLocks(root, next);
      setLocked(next);
    },
    [locked, root, store]
  );

  const onMove = useCallback(
    (paths: ReadonlySet<string>, pending: boolean) => {
      const state = store.getState();
      if (
        !repositoryId ||
        state.revisions.isCommitting ||
        lastLoadedRepositoryIdSelector(state) !== repositoryId
      )
        return;
      const index = selectLastLoadedRepositoryStatusFileIndexes(state);
      if (!index) return;
      const entries: Record<string, boolean> = Object.create(null);
      for (const path of paths) {
        // Status can change while dragging. Recheck the source and preserve
        // resolved conflicts, whose staged resolution is needed at commit.
        if (
          !index.statusByPath[path] ||
          locked.has(path) ||
          index.stagedPathsSet.has(path) === pending ||
          (!pending && index.resolvedConflictPathsSet.has(path))
        )
          continue;
        entries[path] = pending;
      }
      if (!Object.keys(entries).length) return;
      dispatch(setOptimisticStagingBulk({ repositoryId, entries }));
      setPicked(null);
    },
    [store, repositoryId, dispatch, locked]
  );

  const shared = {
    flat,
    locked,
    selection,
    disabled: isCommitting,
    onPick: setPicked,
    onLock,
    onMove,
    onPreview,
    setDropTarget,
  };
  return (
    <>
      <div
        ref={targetRef}
        css={{ height: "55%", flexShrink: 0, maxHeight: "calc(100% - 70px)" }}
      >
        <ChangePane
          {...shared}
          pending={false}
          group={groups.changes}
          dropTarget={dropTarget === false}
        />
      </div>
      <div
        {...handleProps}
        aria-label={t("submit.groups.resize")}
        css={[
          resizeHandleStyle,
          {
            height: 5,
            cursor: "row-resize",
            touchAction: "none",
            flexShrink: 0,
          },
        ]}
      />
      <div css={{ flex: 1, minHeight: 0 }}>
        <ChangePane
          {...shared}
          pending
          group={groups.pending}
          dropTarget={dropTarget === true}
        />
      </div>
    </>
  );
}
