// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { RepositoryViewModalConnected } from "@renderer/components/connected/RepositoryViewModalConnected";
import { getActiveOperation } from "@renderer/observability/activeOperations";
import {
  afterPaint,
  markAfterPaint,
} from "@renderer/observability/markAfterPaint";
import { markFirstUsable } from "@renderer/observability/markFirstUsable";
import { openOperation } from "@renderer/observability/operation";
import { toOperationRef } from "@renderer/observability/operationRefs";
import { useFirstVisible } from "@renderer/observability/useFirstVisible";
import { addRepositoryViewPath } from "@renderer/state/actions/addRepositoryViewPath";
import { filesTreeListDirectory } from "@renderer/state/actions/filesTreeListDirectory";
import { filesTreeListTrackedChildren } from "@renderer/state/actions/filesTreeListTrackedChildren";
import { filesTreeOpenItem } from "@renderer/state/actions/filesTreeOpenItem";
import { useAppDispatch, useAppSelector } from "@renderer/state/hooks";
import { fileTreeSelectedPathSelector } from "@renderer/state/selectors/fileTreeSelectedPathSelector";
import { lastLoadedRepositoryFileTreeSelector } from "@renderer/state/selectors/lastLoadedRepositoryFileTreeSelector";
import {
  lastLoadedRepositoryBranchNameSelector,
  lastLoadedRepositoryIdSelector,
  lastLoadedRepositoryIsVirtualizedSelector,
  lastLoadedRepositoryOutOfViewPathsSelector,
  lastLoadedRepositoryRepositoryPathSelector,
  lastLoadedRepositoryRevisionLocalSelector,
} from "@renderer/state/selectors/lastLoadedRepositorySelector";
import { buildRevealablePaths } from "@renderer/utils/buildRevealablePaths";
import { buildFileBrowserUrl } from "@renderer/utils/urlHelpers";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { push } from "redux-first-history";

import { FilesTree } from "../../FilesTree";
import { FilesTreeContextMenuConnected } from "../FilesTreeContextMenuConnected";

import type { OperationHandle } from "@renderer/observability/operation";
import type { FsNode } from "@shared/fs";

// Lore's "no revision yet" sentinel (repoLastUpdatedMiddleware.ts has the
// same constant under the same name) — revisionLocal reads this briefly
// before the first real status read lands. Loading a tree from it always
// fails, so there's no point dispatching at all.
const ZERO_HASH =
  "0000000000000000000000000000000000000000000000000000000000000000";

const EMPTY_REVEALABLE_PATHS: ReadonlySet<string> = new Set();

export interface IFilesTreeConnectedProps {
  scrollElement?: HTMLElement | null;
}

export const FilesTreeConnected = ({
  scrollElement,
}: IFilesTreeConnectedProps) => {
  const { t } = useTranslation();
  const dispatch = useAppDispatch();

  const repositoryId = useAppSelector(lastLoadedRepositoryIdSelector);
  const repositoryPath = useAppSelector(
    lastLoadedRepositoryRepositoryPathSelector
  );
  const branchName = useAppSelector(lastLoadedRepositoryBranchNameSelector);
  const filesTree = useAppSelector(lastLoadedRepositoryFileTreeSelector);
  // Primitives, not the revision object: it is rebuilt on every status read and
  // would churn the callback identities the row comparators compare.
  const hashId = useAppSelector(lastLoadedRepositoryRevisionLocalSelector);
  const selectedFilePath = useAppSelector(fileTreeSelectedPathSelector);
  const historyPath = useAppSelector((state) =>
    new URLSearchParams(state.router?.location?.search).get("file")
  );
  const isLoading = useAppSelector((state) => state.branches.isSwitchingBranch);
  const showOutOfView = useAppSelector(
    (state) => state.filesTree.filters.showOutOfView
  );
  const outOfViewPaths = useAppSelector(
    lastLoadedRepositoryOutOfViewPathsSelector
  );
  const revealablePaths = useMemo(
    () =>
      showOutOfView
        ? buildRevealablePaths(outOfViewPaths)
        : EMPTY_REVEALABLE_PATHS,
    [showOutOfView, outOfViewPaths]
  );
  const isVirtualizedRepository = useAppSelector(
    lastLoadedRepositoryIsVirtualizedSelector
  );
  // Read for the "already fetched/in flight" guards below, not for render —
  // the decorated tree the selector above already merges this into.
  const trackedChildrenForRevision = useAppSelector((state) =>
    hashId ? state.filesTree.trackedChildren[hashId] : undefined
  );

  // True while an Add-to-view request is in flight; disables every row, not
  // just the clicked one, since concurrent requests would race on the same
  // pre-update view and drop a path. UI-only.
  const [isAddingToView, setIsAddingToView] = useState(false);
  // Opened as a fallback when the active view's rules can't be edited by
  // Add to view alone (addRepositoryViewPath's unrepresentable result).
  const [isViewModalOpen, setIsViewModalOpen] = useState(false);

  // Paths with a tracked fetch in flight, keyed by revision + path, not
  // path alone — a stale completion for an old revision must not clear a
  // new revision's same-named entry. Nothing clears this on hashId change:
  // each key is already revision-scoped, and its own .finally() below
  // removes it once that request settles. Null-prototype: the key embeds a
  // repo-controlled path, which could otherwise collide with an inherited
  // Object.prototype member (AGENTS.md).
  const pendingTrackedPathsRef = useRef<Record<string, true>>(
    Object.create(null)
  );
  // Paths whose last attempt failed, same revision+path keying. Checked
  // only by the automatic backfill walk below, not here: a request this
  // function dispatches (click-driven or automatic) always gets a fresh
  // try, clearing a prior failure; the walk is what would otherwise retry
  // a known-bad path on every unrelated tree update.
  const failedTrackedPathsRef = useRef<Record<string, true>>(
    Object.create(null)
  );

  const fetchTrackedChildren = useCallback(
    (path: string, parentNodeId: number, operation?: string) => {
      if (!hashId || hashId === ZERO_HASH) return;
      if (!repositoryId || !repositoryPath) return;
      const pendingKey = `${hashId}:${path}`;
      if (pendingTrackedPathsRef.current[pendingKey]) return;
      pendingTrackedPathsRef.current[pendingKey] = true;
      delete failedTrackedPathsRef.current[pendingKey];
      dispatch(
        filesTreeListTrackedChildren({
          hashId,
          repositoryPath,
          repository: repositoryId,
          revision: hashId,
          path,
          parentNodeId,
          ...(operation ? { operation } : {}),
        })
      )
        .then((action) => {
          if (filesTreeListTrackedChildren.rejected.match(action)) {
            failedTrackedPathsRef.current[pendingKey] = true;
          }
        })
        .finally(() => {
          delete pendingTrackedPathsRef.current[pendingKey];
        });
    },
    [dispatch, hashId, repositoryId, repositoryPath]
  );

  // Seeds every top-level trackedNodeId. Gated on the cache, not a ref that
  // marks the revision done on dispatch: a failed request never populates
  // the cache, so that would strand this revision with no retry path.
  // pendingTrackedPathsRef above already stops a concurrent duplicate
  // dispatch while one is genuinely in flight.
  useEffect(() => {
    if (!showOutOfView || !hashId) return;
    if (trackedChildrenForRevision?.[""] !== undefined) return;
    fetchTrackedChildren("", 0);
  }, [showOutOfView, hashId, trackedChildrenForRevision, fetchTrackedChildren]);

  // Paths the user tried to open before a trackedNodeId was known for them
  // (the fallback stub has none yet) — set/cleared by onDirectoryClick.
  // Nothing else re-opens a row once the real, nodeId-bearing node replaces
  // it, so the backfill effect below replays this once one arrives. Unlike
  // pendingTrackedPathsRef, this isn't keyed by revision, so it does need
  // clearing on a switch — an old open intent must not fetch a same-named
  // path in the new one.
  const desiredOpenPathsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    desiredOpenPathsRef.current.clear();
  }, [hashId]);

  // Backfills (a) a directory expanded before the toggle turned on, so
  // FilesTree's isFetched guard already skipped calling onDirectoryClick on
  // it, and (b) a path in desiredOpenPathsRef above. Cascades on its own:
  // fetching one level attaches trackedNodeId to its own already-fetched
  // children via the selector, which re-triggers this effect and reaches
  // the next level down. Scoped to directories outOfViewPaths says could
  // actually reveal excluded content — without that, this would fetch
  // every tracked-node-id-bearing directory, which given the root tracked
  // listing covers the whole revision, is every directory in the repo.
  // Skips a path with a known-failed attempt so a persistent error (a
  // stale node id, an SDK error) isn't retried on every tree update —
  // fetchTrackedChildren clears that on any fresh attempt of its own.
  useEffect(() => {
    if (!showOutOfView || !hashId) return;
    const walk = (nodes: FsNode[]) => {
      for (const node of nodes) {
        if (node.type !== "directory") continue;
        if (
          (node.isFetched ||
            desiredOpenPathsRef.current.has(node.relativePath)) &&
          node.trackedNodeId !== undefined &&
          trackedChildrenForRevision?.[node.relativePath] === undefined &&
          !failedTrackedPathsRef.current[`${hashId}:${node.relativePath}`] &&
          revealablePaths.has(node.relativePath)
        ) {
          fetchTrackedChildren(node.relativePath, node.trackedNodeId);
        }
        if (node.children) walk(node.children);
      }
    };
    walk(filesTree);
  }, [
    showOutOfView,
    hashId,
    filesTree,
    trackedChildrenForRevision,
    revealablePaths,
    fetchTrackedChildren,
  ]);

  const onFileClick = useCallback(
    (node: FsNode) => {
      if (!repositoryId || !branchName || !hashId) return;
      if (node.type !== "directory") {
        const url = buildFileBrowserUrl(
          repositoryId,
          branchName,
          node.relativePath
        );

        dispatch(push(url));
      }
    },
    [dispatch, hashId, repositoryId, branchName]
  );

  // Tracked-only and out-of-view rows have no local file to open; rows under a
  // symlink get no context menu either.
  const onFileDoubleClick = useCallback(
    (node: FsNode) => {
      if (node.isTrackedOnly || node.isOutOfView || node.isInsideSymlink) {
        return;
      }
      dispatch(filesTreeOpenItem({ relativePath: node.relativePath }));
    },
    [dispatch]
  );

  // Expand marks scheduled but not yet painted; null once unmounted, so a
  // listing that lands afterwards is settled instead of marked.
  const pendingExpandMarksRef = useRef<Map<OperationHandle, () => void> | null>(
    null
  );
  useEffect(() => {
    const pendingMarks = new Map<OperationHandle, () => void>();
    pendingExpandMarksRef.current = pendingMarks;
    return () => {
      pendingExpandMarksRef.current = null;
      for (const [op, cancel] of pendingMarks) {
        cancel();
        op.settle("cancelled");
      }
    };
  }, []);

  const onDirectoryClick = useCallback(
    (node: FsNode, willOpen: boolean) => {
      if (!willOpen) {
        desiredOpenPathsRef.current.delete(node.relativePath);
        return;
      }
      desiredOpenPathsRef.current.add(node.relativePath);
      if (!hashId) return;
      // A tracked-only node has no disk path to list — readDirTree would
      // just error, and applyDirectoryListing already drops a reply for a
      // path never in filesTree.list.
      // FilesTree calls this with willOpen only for an unfetched folder, so an
      // already-fetched expand opens no operation.
      let operation: string | undefined;
      if (!node.isTrackedOnly) {
        const op = openOperation("expandFolder", "user");
        operation = toOperationRef(op);
        dispatch(
          filesTreeListDirectory({
            hashId,
            level: 0,
            path: `/${node.relativePath}`,
            operation,
          })
        ).then((action) => {
          if (filesTreeListDirectory.fulfilled.match(action)) {
            const pendingMarks = pendingExpandMarksRef.current;
            if (!pendingMarks) {
              op.settle("cancelled");
              return;
            }
            pendingMarks.set(op, markAfterPaint(op));
            void op.whenFirstVisible().then(() => pendingMarks.delete(op));
            op.settleWhenVisible("ok");
          } else {
            op.settle("error");
          }
        });
      }
      // The backfill effect above covers an already-fetched node (where
      // FilesTree never calls this at all); this covers a first-time
      // expand under the toggle, same guards either way (except the
      // failure skip — an explicit click always gets a fresh attempt).
      if (
        showOutOfView &&
        node.trackedNodeId !== undefined &&
        trackedChildrenForRevision?.[node.relativePath] === undefined &&
        revealablePaths.has(node.relativePath)
      ) {
        fetchTrackedChildren(node.relativePath, node.trackedNodeId, operation);
      }
    },
    [
      hashId,
      dispatch,
      showOutOfView,
      trackedChildrenForRevision,
      revealablePaths,
      fetchTrackedChildren,
    ]
  );

  const pagination = useAppSelector((state) =>
    hashId ? state.filesTree.pagination[hashId] : undefined
  );
  // Read through a ref so the callback identity stays stable across pages.
  const paginationRef = useRef(pagination);
  paginationRef.current = pagination;

  const pendingMorePathsRef = useRef<Record<string, true>>(Object.create(null));

  const onShowMore = useCallback(
    (relativePath: string) => {
      if (!hashId) return;
      const progress = paginationRef.current?.[relativePath];
      if (!progress || progress.isLoadingMore) return;
      // The store flag reaches this callback only after a re-render; this
      // guard covers a second click before then.
      const key = `${hashId}:${relativePath}`;
      if (pendingMorePathsRef.current[key]) return;
      pendingMorePathsRef.current[key] = true;
      dispatch(
        filesTreeListDirectory({
          hashId,
          level: 0,
          path: `/${relativePath}`,
          offset: progress.loaded,
        })
      ).finally(() => {
        delete pendingMorePathsRef.current[key];
      });
    },
    [hashId, dispatch]
  );

  const onAddToView = useCallback(
    async (node: FsNode) => {
      if (!repositoryPath || !repositoryId || isAddingToView) return;
      setIsAddingToView(true);
      try {
        const result = await dispatch(
          addRepositoryViewPath({
            repositoryPath,
            repositoryId,
            path: node.relativePath,
          })
        ).unwrap();
        if (result.unrepresentable) setIsViewModalOpen(true);
      } catch {
        // addRepositoryViewPath already surfaces an alert banner.
      } finally {
        setIsAddingToView(false);
      }
    },
    [dispatch, isAddingToView, repositoryId, repositoryPath]
  );

  const onCloseViewModal = useCallback(() => setIsViewModalOpen(false), []);

  // FilesTree has no empty-repository placeholder; a listed-but-empty root is
  // the empty state.
  const rootListedEmpty = useAppSelector((state) =>
    hashId ? state.filesTree.list[hashId]?.length === 0 : false
  );
  const isTreeReady = filesTree.length > 0 || rootListedEmpty;
  useFirstVisible(getActiveOperation("openRepository"), isTreeReady);
  useLayoutEffect(() => {
    if (!isTreeReady) return;
    return afterPaint(() => markFirstUsable("tree"));
  }, [isTreeReady]);

  return (
    <>
      <FilesTree
        tree={filesTree}
        pagination={pagination}
        onShowMore={onShowMore}
        selectedFilePath={
          selectedFilePath || (historyPath ? "/" + historyPath : "")
        }
        showOutOfView={showOutOfView}
        scrollElement={scrollElement}
        onFileClick={onFileClick}
        onDirectoryClick={onDirectoryClick}
        onFileDoubleClick={onFileDoubleClick}
        onAddToView={onAddToView}
        isAddingToView={isAddingToView}
        isLoading={isLoading}
        isVirtualizedRepository={isVirtualizedRepository}
        loadingLabel={t("filesTree.switchingBranch")}
      />
      <FilesTreeContextMenuConnected />
      <RepositoryViewModalConnected
        isOpen={isViewModalOpen}
        onClose={onCloseViewModal}
      />
    </>
  );
};
