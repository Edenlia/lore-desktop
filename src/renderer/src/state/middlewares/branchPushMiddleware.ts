// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { type Middleware, type MiddlewareAPI } from "@reduxjs/toolkit";
import { isWouldBlockError } from "@renderer/utils/wouldBlockError";

import { dispatchBranchListRefresh } from "./branchListRefreshRules";
import {
  DEFAULT_REVISIONS_LIST,
  MAX_GAP_FILL_REVISIONS,
  loreRevisionHistory,
} from "../actions/loreRevisionHistory";
import {
  lastLoadedRepositoryBranchIdSelector,
  lastLoadedRepositorySelector,
} from "../selectors/lastLoadedRepositorySelector";
import { revisionsHistorySelectedBranchIdSelector } from "../selectors/revisionsHistorySelectedBranchIdSelector";
import { remoteBranchTipsPushed } from "../slices/branchesSlice";
import { getBranchRevisions } from "../slices/revisionShards";

import type { SliceRepository } from "../slices/repositoriesSlice";
import type { AppDispatch, RootState } from "../store";
import type { BranchPush, BranchPushBatch } from "@shared/branchPushes";

export const BRANCH_PUSH_RETRY_MS = 5_000;
export const BRANCH_PUSH_RECONCILE_MS = 60_000;
const MAX_BRANCH_PUSH_RETRIES = 6;

type Repository = Pick<SliceRepository, "id" | "repositoryPath">;

function shownBranchIds(
  state: RootState,
  repositoryId: string
): Record<string, true> {
  const shown: Record<string, true> = Object.create(null);
  const local = state.branches.list[repositoryId]?.local ?? {};
  for (const id of Object.keys(local)) shown[id] = true;
  for (const id of [
    state.branches.selectedBranchId,
    lastLoadedRepositoryBranchIdSelector(state),
    revisionsHistorySelectedBranchIdSelector(state),
  ]) {
    if (id) shown[id] = true;
  }
  return shown;
}

function newestRevisionNumber(
  revisions: Record<string, { revisionNumber?: unknown }>
): number | undefined {
  let newest: number | undefined;
  for (const entry of Object.values(revisions)) {
    const number = entry?.revisionNumber;
    if (typeof number !== "number") continue;
    if (newest === undefined || number > newest) newest = number;
  }
  return newest;
}

export function newRevisionsLength(
  push: BranchPush,
  newestKnown: number
): number {
  const sinceKnown = push.revisionNumber - newestKnown + 1;
  return Math.min(Math.max(sinceKnown, 2), MAX_GAP_FILL_REVISIONS + 1);
}

function isBranchPush(value: unknown): value is BranchPush {
  const push = value as Partial<BranchPush> | null;
  return (
    typeof push?.branch === "string" &&
    push.branch.length > 0 &&
    typeof push.revision === "string" &&
    push.revision.length > 0 &&
    typeof push.revisionNumber === "number"
  );
}

export interface BranchPushHandler {
  handle(batch: BranchPushBatch): void;
  dispose(): void;
}

export function createBranchPushHandler(
  storeApi: MiddlewareAPI<AppDispatch, RootState>
): BranchPushHandler {
  const inFlight: Record<string, true> = Object.create(null);
  const queued: Record<string, BranchPush> = Object.create(null);
  const retryTimers: Record<
    string,
    ReturnType<typeof setTimeout>
  > = Object.create(null);
  let disposed = false;
  let lastReconcileAt: number | undefined;
  let reconcileTimer: ReturnType<typeof setTimeout> | undefined;

  const isLoaded = (repository: Repository): boolean => {
    const loaded = lastLoadedRepositorySelector(storeApi.getState());
    return (
      loaded?.id === repository.id &&
      loaded.repositoryPath === repository.repositoryPath
    );
  };

  const settle = (repository: Repository, key: string): void => {
    delete inFlight[key];
    const next = queued[key];
    if (!next) return;
    delete queued[key];
    readNewRevisions(repository, next, 0);
  };

  const enqueueHistoryRead = (
    repository: Repository,
    push: BranchPush
  ): void => {
    const key = `${repository.id}\0${push.branch}`;
    if (inFlight[key]) {
      if (push.revisionNumber > 0 || !queued[key]) queued[key] = push;
      return;
    }
    readNewRevisions(repository, push, 0);
  };

  const readNewRevisions = (
    repository: Repository,
    push: BranchPush,
    attempt: number
  ): void => {
    const key = `${repository.id}\0${push.branch}`;
    if (disposed || !isLoaded(repository)) return;
    const cached = getBranchRevisions(
      storeApi.getState().revisions.list[repository.id],
      push.branch
    );
    const newestKnown = cached ? newestRevisionNumber(cached) : undefined;
    if (!cached || newestKnown === undefined || cached[push.revision]) {
      settle(repository, key);
      return;
    }
    inFlight[key] = true;
    const length =
      push.revisionNumber > 0
        ? newRevisionsLength(push, newestKnown)
        : DEFAULT_REVISIONS_LIST;
    void Promise.resolve(
      storeApi.dispatch(
        loreRevisionHistory({
          globalArgs: { local: false, remote: true, noBlock: true },
          background: true,
          priority: "background",
          repositoryId: repository.id,
          path: repository.repositoryPath,
          fromRevision: push.revision,
          branchKey: push.branch,
          length,
          onlyBranch: true,
          force: true,
        })
      )
    ).then((result) => {
      const error = (result as { error?: unknown } | undefined)?.error;
      if (
        !disposed &&
        isWouldBlockError(error) &&
        attempt < MAX_BRANCH_PUSH_RETRIES
      ) {
        retryTimers[key] = setTimeout(() => {
          delete retryTimers[key];
          const latest = queued[key] ?? push;
          delete queued[key];
          readNewRevisions(repository, latest, attempt + 1);
        }, BRANCH_PUSH_RETRY_MS);
        return;
      }
      settle(repository, key);
    });
  };

  const reconcileViewedBranch = (repository: Repository): void => {
    if (disposed || !isLoaded(repository)) return;
    const state = storeApi.getState();
    const branchId = revisionsHistorySelectedBranchIdSelector(state);
    if (!branchId) return;
    const remoteTip =
      state.branches.list[repository.id]?.remote?.[branchId]?.latest;
    if (!remoteTip) return;
    enqueueHistoryRead(repository, {
      branch: branchId,
      revision: remoteTip,
      revisionNumber: 0,
    });
  };

  const reconcile = (repository: Repository): void => {
    if (disposed || !isLoaded(repository)) return;
    lastReconcileAt = Date.now();
    void dispatchBranchListRefresh(
      storeApi.dispatch,
      repository,
      { local: "none", remote: "force", fullRemote: "always" },
      { background: true }
    ).then(() => reconcileViewedBranch(repository));
  };

  const requestReconcile = (repository: Repository): void => {
    if (reconcileTimer !== undefined) return;
    const wait =
      lastReconcileAt === undefined
        ? 0
        : lastReconcileAt + BRANCH_PUSH_RECONCILE_MS - Date.now();
    if (wait <= 0) {
      reconcile(repository);
      return;
    }
    reconcileTimer = setTimeout(() => {
      reconcileTimer = undefined;
      reconcile(repository);
    }, wait);
  };

  const handle = (batch: BranchPushBatch): void => {
    if (disposed) return;
    const state = storeApi.getState();
    const repository = lastLoadedRepositorySelector(state);
    if (
      !repository ||
      repository.isLocalOnly ||
      repository.repositoryPath !== batch?.repositoryPath
    ) {
      return;
    }
    if (batch.overflowed) {
      requestReconcile(repository);
      return;
    }
    const pushes = Array.isArray(batch.pushes)
      ? batch.pushes.filter(isBranchPush)
      : [];
    if (pushes.length === 0) return;

    storeApi.dispatch(
      remoteBranchTipsPushed({
        repositoryId: repository.id,
        tips: pushes.map(({ branch, revision }) => ({ branch, revision })),
      })
    );

    const shown = shownBranchIds(storeApi.getState(), repository.id);
    for (const push of pushes) {
      if (!shown[push.branch]) continue;
      enqueueHistoryRead(repository, push);
    }
  };

  const dispose = (): void => {
    disposed = true;
    for (const timer of Object.values(retryTimers)) clearTimeout(timer);
    if (reconcileTimer !== undefined) clearTimeout(reconcileTimer);
  };

  return { handle, dispose };
}

export const branchPushMiddleware: Middleware = (
  storeApi: MiddlewareAPI<AppDispatch, RootState>
) => {
  const handler = createBranchPushHandler(storeApi);
  window.api.onBranchPushes?.(handler.handle);
  return (next) => (action) => next(action);
};
