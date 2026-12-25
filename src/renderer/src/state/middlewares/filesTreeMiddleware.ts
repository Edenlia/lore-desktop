// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { createSelector } from "@reduxjs/toolkit";
import { replaceActiveOperation } from "@renderer/observability/activeOperations";
import { openOperation } from "@renderer/observability/operation";
import { toOperationRef } from "@renderer/observability/operationRefs";
import { findFirstStatusFilePath } from "@renderer/utils/findFirstStatusFilePath";
import { isSupportedImage } from "@renderer/utils/isSupportedImage";
import { getStatusFilesSummary } from "@renderer/utils/statusFilesSummary";
import {
  buildConflictsUrl,
  buildFileBrowserUrl,
  buildSubmitFlowUrl,
  matchConflictsFlowPath,
  matchFileBrowserPath,
  matchRevisionsPath,
  matchSubmitFlowPath,
  safeDecode,
} from "@renderer/utils/urlHelpers";
import config from "@shared/config";
import {
  BlockResolutionChoice,
  ConflictResolutionSide,
} from "@shared/conflicts";
import { hashRepositoryPath } from "@shared/hashRepositoryPath";
import { LOCATION_CHANGE, push, replace } from "redux-first-history";

import { createPreviewCache } from "./previewCache";
import { filesTreeForceLoadFile } from "../actions/filesTreeForceLoadFile";
import { filesTreeListDirectories } from "../actions/filesTreeListDirectories";
import { filesTreeListDirectory } from "../actions/filesTreeListDirectory";
import { filesTreeLoadFile } from "../actions/filesTreeLoadFile";
import { filesTreeLoadFileMetadata } from "../actions/filesTreeLoadFileMetadata";
import { initConflictFile } from "../actions/initConflictFile";
import { childrenAt } from "../actions/listingLimit";
import { loreLoadRepository } from "../actions/loreLoadRepository";
import { loreRevisionSync } from "../actions/loreRevisionSync";
import { fileTreeSelectedPathSelector } from "../selectors/fileTreeSelectedPathSelector";
import {
  BASE_SUFFIX,
  MINE_SUFFIX,
  THEIRS_SUFFIX,
} from "../selectors/lastLoadedRepositoryFileTreeSelector";
import {
  lastLoadedRepositorySelector,
  lastLoadedRepositoryStatusFilesSelector,
} from "../selectors/lastLoadedRepositorySelector";
import { selectedFileConflictResolvedRowsSelector } from "../selectors/selectedFileConflictResolvedRowsSelector";
import {
  discardPreviews,
  filesTreeFileOpenedFromCache,
  invalidateFiles,
  pruneFilesTree,
} from "../slices/filesTreeSlice";
import { updateRevisionLocal } from "../slices/repositoriesSlice";
import {
  setAllBlockConflictResolutions,
  setConflictResolution,
} from "../slices/submitFlowSlice";

import type { AppDispatch, RootState } from "../store";
import type { Middleware, MiddlewareAPI } from "@reduxjs/toolkit";
import type { OperationHandle } from "@renderer/observability/operation";

const lastFileBrowserPathByBranch: Record<string, string> = Object.create(null);

// Scoped by checkout so another repository on a same-named branch can't restore this one's file.
const lastPathKey = (
  repositoryId: string,
  repositoryPath: string,
  branchName: string
) =>
  JSON.stringify([
    repositoryId,
    hashRepositoryPath(repositoryPath),
    branchName,
  ]);

interface FileSelection {
  key: string;
  op: OperationHandle;
  // Set once the load outcome is reported; later supersession of the
  // navigation no longer cuts the work short.
  settling: boolean;
}

// Aborted loads are supersession, handled where the next navigation opens.
const isFailedLoad = (result: unknown): boolean =>
  typeof result === "object" &&
  result !== null &&
  "error" in result &&
  !(result as { meta?: { aborted?: boolean } }).meta?.aborted;

const firstChange = createSelector(
  [lastLoadedRepositoryStatusFilesSelector],
  (files) => files && findFirstStatusFilePath(files, () => true)
);

// Dispatches tree fetches based on the current URL to compose the required tree of folders and files
export const filesTreeMiddleware: Middleware = (
  storeApi: MiddlewareAPI<AppDispatch, RootState>
) => {
  const trimPreviews = createPreviewCache();
  // In-flight file content/diff/metadata loads for the selected file. A new
  // navigation aborts them — cancelling their fileDiff/fileHistory invokes —
  // so the newly selected file's reads start immediately instead of queueing
  // behind superseded ones.
  const pendingFileLoads = new Set<{ abort: () => void }>();
  // Refcounted in-flight content loads per (hashId, path). The cache guard
  // must miss for these: an aborted reload's stale re-flag lands a microtask
  // after a synchronous navigation runs the guard, so isLoaded alone would
  // serve pre-change bytes. Metadata loads are untracked on purpose.
  const inFlightContentPaths = new Map<string, number>();
  const contentKey = (hashId: string, path: string) => `${hashId}\u0000${path}`;
  const trackFileLoad = <T extends { abort: () => void } & Promise<unknown>>(
    load: T,
    key?: string
  ): T => {
    pendingFileLoads.add(load);
    if (key) {
      inFlightContentPaths.set(key, (inFlightContentPaths.get(key) ?? 0) + 1);
    }
    const drop = () => {
      pendingFileLoads.delete(load);
      if (key) {
        const count = inFlightContentPaths.get(key) ?? 0;
        if (count <= 1) inFlightContentPaths.delete(key);
        else inFlightContentPaths.set(key, count - 1);
      }
    };
    load.then(drop, drop);
    return load;
  };
  // Monotonic navigation stamp. The handler awaits between dispatches, so a
  // superseded run must bail after each await or it would keep dispatching
  // loads for a file the user already left.
  let fileNavGeneration = 0;

  // The file the latest navigation selected. A re-navigation to the same file
  // (sync or status-read `replace`) keeps its operation instead of opening a
  // user selection nobody made.
  let lastSelection: FileSelection | undefined;
  const selectFile = (
    previous: FileSelection | undefined,
    key: string
  ): FileSelection => {
    if (previous?.key === key) {
      lastSelection = previous;
      return previous;
    }
    const op = openOperation("selectFile", "user");
    replaceActiveOperation("selectFile", op)?.supersededBy(op);
    lastSelection = { key, op, settling: false };
    return lastSelection;
  };
  const settleSelection = (
    selection: FileSelection,
    outcome: "ok" | "error"
  ): void => {
    selection.settling = true;
    if (outcome === "ok") selection.op.settleWhenVisible("ok");
    else selection.op.settle("error");
  };
  // A later navigation that selected no file cut this one short.
  const releaseSelection = (selection: FileSelection | undefined): void => {
    if (!selection || selection === lastSelection || selection.settling) {
      return;
    }
    selection.op.settle("cancelled");
  };

  // isReloading covers watcher-dispatched reloads, which bypass
  // inFlightContentPaths.
  const isCached = (
    state: RootState,
    hashId: string,
    path: string
  ): boolean => {
    const { files, staleFiles } = state.filesTree;
    const entry = files[hashId]?.[path];
    return Boolean(
      entry?.isLoaded &&
      !entry.isReloading &&
      !staleFiles[hashId]?.[path] &&
      !inFlightContentPaths.has(contentKey(hashId, path))
    );
  };

  // Other revisions' file buckets are unreachable (selectors read
  // revisionLocal) and would retain ArrayBuffers all session — drop them.
  const pruneStaleBuckets = (hashId: string) => {
    if (!hashId) return;
    const { files, staleFiles } = storeApi.getState().filesTree;
    const hasStale =
      Object.keys(files).some((key) => key !== hashId) ||
      Object.keys(staleFiles).some((key) => key !== hashId);
    if (hasStale) {
      storeApi.dispatch(pruneFilesTree({ keepHashId: hashId }));
    }
  };

  return (next) => async (unknownAction) => {
    const action = unknownAction as { type: string; payload: unknown };
    const locationBefore = loreLoadRepository.fulfilled.match(action)
      ? storeApi.getState().router.location
      : undefined;
    next(action);

    if (
      filesTreeLoadFile.fulfilled.match(action) ||
      filesTreeForceLoadFile.fulfilled.match(action) ||
      filesTreeFileOpenedFromCache.match(action)
    ) {
      const state = storeApi.getState();
      const repository = lastLoadedRepositorySelector(state);
      const hashId = repository?.statusRevision?.revisionLocal;
      const bucket = hashId && state.filesTree.files[hashId];
      // Conflict resolution reads multiple related entries together.
      if (
        repository &&
        hashId &&
        bucket &&
        !getStatusFilesSummary(repository.statusFiles).hasConflict
      ) {
        const path = filesTreeFileOpenedFromCache.match(action)
          ? action.payload.path
          : action.meta.arg.path;
        const paths = trimPreviews(
          bucket,
          path,
          fileTreeSelectedPathSelector(state)
        );
        if (paths.length) storeApi.dispatch(discardPreviews({ hashId, paths }));
      }
    }

    // Fetch metadata in background for conflict file variants. Skip ~base —
    // the common-ancestor revision isn't directly exposed by status, and an
    // unqualified fileHistory call would just return "latest local" (the
    // same data we'd get for ~mine). Saves one SDK call per conflict file.
    if (filesTreeLoadFile.fulfilled.match(action)) {
      const { hashId, path, repositoryPath, filePath } = action.meta.arg;
      const isMine = path.endsWith(MINE_SUFFIX);
      const isTheirs = path.endsWith(THEIRS_SUFFIX);

      if (filePath && (isMine || isTheirs)) {
        const statusRevision = lastLoadedRepositorySelector(
          storeApi.getState()
        )?.statusRevision;
        const revision = isMine
          ? statusRevision?.revisionLocal
          : statusRevision?.revisionMerged;

        trackFileLoad(
          storeApi.dispatch(
            filesTreeLoadFileMetadata({
              hashId,
              path,
              repositoryPath,
              filePath,
              ...(revision ? { revision } : {}),
            })
          )
        );
      }
      return;
    }

    // A sync within a branch keeps revisionLocal (the branch head), so neither
    // the status read nor the cache keys notice. Refresh now, not via the watcher.
    if (loreRevisionSync.fulfilled.match(action)) {
      const state = storeApi.getState();
      const repository = lastLoadedRepositorySelector(state);
      const hashId = repository?.statusRevision?.revisionLocal;
      if (!hashId) return;
      const cachedPaths = Object.keys(state.filesTree.files[hashId] ?? {});
      if (cachedPaths.length > 0) {
        storeApi.dispatch(invalidateFiles({ hashId, paths: cachedPaths }));
      }
      const location = state.router.location;
      if (location && matchFileBrowserPath(location.pathname)) {
        storeApi.dispatch(replace(location.pathname));
      }
      return;
    }

    // Proactively refresh root directory when hash updates during branch switch
    if (updateRevisionLocal.match(action)) {
      pruneStaleBuckets(action.payload.revision);
      const state = storeApi.getState();
      const repository = lastLoadedRepositorySelector(state);
      const selectedBranchId = state.branches.selectedBranchId;
      const branch = selectedBranchId
        ? state.branches.list[repository?.id || ""]?.local[selectedBranchId]
        : null;

      if (repository && branch) {
        await storeApi
          .dispatch(
            filesTreeListDirectory({
              hashId: action.payload.revision,
              level: 0,
              path: "/",
            })
          )
          .unwrap();
        // isSwitchingBranch is cleared in branchesSlice on loreBranchSwitch.fulfilled,
        // which fires after this handler. branchSwitchMiddleware then pushes the new URL,
        // triggering LOCATION_CHANGE with isSwitchingBranch already false.
      }
      return;
    }

    // Pre-select first conflict file after a merge updates statusFiles,
    // or refresh the file browser if the hash changed (e.g. non-conflicting merge)
    if (loreLoadRepository.fulfilled.match(action)) {
      const state = storeApi.getState();
      // Commit/sync advance revisionLocal — evict the previous revision's
      // buckets.
      pruneStaleBuckets(
        lastLoadedRepositorySelector(state)?.statusRevision?.revisionLocal ?? ""
      );
      const location = state.router.location;
      // repoSwitchMiddleware already redirected and started the root listing.
      // The key catches a redirect to the same URL (checkouts sharing a root).
      const redirectedDuringLoad =
        locationBefore !== undefined &&
        locationBefore !== null &&
        (locationBefore.pathname !== location?.pathname ||
          locationBefore.key !== location?.key);
      if (location && !redirectedDuringLoad) {
        // On the landing page, navigate to the loaded repository's files browser
        if (location.pathname === config.paths.frontend.landing) {
          const repository = lastLoadedRepositorySelector(state);
          if (repository) {
            storeApi.dispatch(
              push(
                buildFileBrowserUrl(
                  repository.id,
                  repository.statusRevision.branchName
                )
              )
            );
          }
          return;
        }

        const conflictsFlowMatch = matchConflictsFlowPath(location.pathname);
        if (conflictsFlowMatch && !conflictsFlowMatch.params["*"]) {
          const repository = lastLoadedRepositorySelector(state);
          if (repository) {
            const firstConflictPath = findFirstStatusFilePath(
              repository.statusFiles,
              (statusFile) => Boolean(statusFile.flagConflict)
            );
            if (firstConflictPath) {
              storeApi.dispatch(
                push(buildConflictsUrl(repository.id, firstConflictPath))
              );
            }
          }
          return;
        }

        const fileBrowserMatch = matchFileBrowserPath(location.pathname);
        if (fileBrowserMatch) {
          const repository = lastLoadedRepositorySelector(state);
          const hashId = repository?.statusRevision?.revisionLocal ?? "";
          const filePath = safeDecode(fileBrowserMatch.params["*"]) ?? "";
          const isFile = filePath && filePath[filePath.length - 1] !== "/";
          const dirNotLoaded = !state.filesTree.list[hashId]?.length;
          // Bare presence on purpose: retriggering on stale/mid-load entries
          // would reload a conflict file mid-resolution and abort in-flight
          // loads on every watcher status read.
          const fileNotLoaded =
            isFile && !state.filesTree.files[hashId]?.[`/${filePath}`];
          if (hashId && (dirNotLoaded || fileNotLoaded)) {
            storeApi.dispatch(replace(location.pathname));
          }
        }
      }
      return;
    }

    if (action.type === LOCATION_CHANGE) {
      // Any navigation supersedes the previous selection's loads: abort them
      // (cancelling their lore invokes) and stamp this run so continuations of
      // older runs stop dispatching after their next await.
      for (const load of pendingFileLoads) load.abort();
      pendingFileLoads.clear();
      const generation = ++fileNavGeneration;
      // Superseded by selectFile below when this navigation selects a file.
      const previousSelection = lastSelection;
      lastSelection = undefined;
      let selection: FileSelection | undefined;
      let operation: string | undefined;

      const location = storeApi.getState().router.location;
      if (location && location.pathname !== config.paths.frontend.notFound) {
        const fileBrowserMatch = matchFileBrowserPath(location.pathname);
        const conflictsFlowMatch = matchConflictsFlowPath(location.pathname);
        const submitFlowMatch = matchSubmitFlowPath(location.pathname);
        const match =
          fileBrowserMatch ||
          conflictsFlowMatch ||
          submitFlowMatch ||
          matchRevisionsPath(location.pathname);

        if (match) {
          const path =
            safeDecode("*" in match.params ? match.params["*"] : undefined) ??
            "";
          const pathChunks = path.split("/").reduce<string[]>(
            (acc, curr) => {
              if (curr) {
                const lastValue = acc[acc.length - 1];

                acc.push(`${lastValue ? lastValue + "/" : ""}${curr}`);
              }

              return acc;
            },
            [""]
          );

          const isPointingToFile =
            pathChunks.length > 1 && path[path.length - 1] !== "/";

          const state = storeApi.getState();
          const repository = lastLoadedRepositorySelector(state);

          // Pre-select first file when landing on a root URL (no file in path).
          // Handles reload/reopen for conflicts and all navigations for submit flow.
          if (!path && repository) {
            if (conflictsFlowMatch) {
              const firstConflictPath = findFirstStatusFilePath(
                repository.statusFiles,
                (statusFile) => Boolean(statusFile.flagConflict)
              );
              if (firstConflictPath) {
                storeApi.dispatch(
                  push(buildConflictsUrl(repository.id, firstConflictPath))
                );
                return;
              }
            }

            if (submitFlowMatch) {
              const firstModifiedPath = firstChange(state);
              if (firstModifiedPath) {
                storeApi.dispatch(
                  push(buildSubmitFlowUrl(repository.id, firstModifiedPath))
                );
                return;
              }
            }
          }

          const hashId = repository?.statusRevision?.revisionLocal ?? "";
          const fetchedTreeChunks = state.filesTree.list[hashId];
          // Prefer the conflict status entry over an untracked one for the same
          // path so the variant files get loaded.
          const summary =
            repository && getStatusFilesSummary(repository.statusFiles);
          const first = summary?.byPath[path];
          const statusFile = first?.flagConflict
            ? first
            : (summary?.duplicatesByPath[path]?.find((s) => s.flagConflict) ??
              first);

          if (repository?.repositoryPath && hashId) {
            if (isPointingToFile) {
              // Skip loading file content during a branch switch — the SDK is still in a
              // transitional state and concurrent loreInvoke calls can cause errors.
              // branchSwitchMiddleware pushes the new URL after isSwitchingBranch is cleared,
              // triggering a fresh LOCATION_CHANGE where this block runs normally.
              if (!storeApi.getState().branches.isSwitchingBranch) {
                const currentSelection = selectFile(
                  previousSelection,
                  `${repository.id}\u0000/${path}`
                );
                selection = currentSelection;
                operation = currentSelection.op.isDone()
                  ? undefined
                  : toOperationRef(currentSelection.op);
                const loadFileCommonArgs = {
                  hashId,
                  repositoryPath: repository.repositoryPath,
                  ...(operation ? { operation } : {}),
                };

                if (statusFile?.flagConflict) {
                  const mainKey = `/${path}`;
                  const mainEntry = state.filesTree.files[hashId]?.[mainKey];
                  let isBinary = false;
                  let loadedContent = false;
                  if (mainEntry && isCached(state, hashId, mainKey)) {
                    isBinary = mainEntry.file.isBinary;
                    storeApi.dispatch(
                      filesTreeFileOpenedFromCache({ path: mainKey })
                    );
                  } else {
                    loadedContent = true;
                    try {
                      // Load main file first to determine binary status
                      // May not exist on disk if the remote side deleted it (delete conflict)
                      const mainFileResult = await trackFileLoad(
                        storeApi.dispatch(
                          filesTreeLoadFile({
                            ...loadFileCommonArgs,
                            path: mainKey,
                          })
                        ),
                        contentKey(hashId, mainKey)
                      ).unwrap();
                      isBinary = mainFileResult.file.isBinary;
                    } catch {
                      // File doesn't exist on disk — assume text and continue loading variants
                    }
                    // Superseded (incl. aborted) — don't load variants for a
                    // file the user already switched away from.
                    if (generation !== fileNavGeneration) {
                      releaseSelection(currentSelection);
                      return;
                    }
                  }

                  const isImage = isSupportedImage(path);

                  // Skip loading conflict variants for images - protocol will serve them
                  if (!isImage) {
                    const variantPaths = [`${mainKey}${THEIRS_SUFFIX}`];
                    if (!isBinary) {
                      variantPaths.push(
                        `${mainKey}${BASE_SUFFIX}`,
                        `${mainKey}${MINE_SUFFIX}`
                      );
                    }

                    // Re-read state: a watcher invalidation may have landed
                    // during the main-file await above.
                    const postAwaitState = storeApi.getState();
                    const cachedFiles = postAwaitState.filesTree.files[hashId];
                    const fileLoads: Promise<unknown>[] = [];
                    for (const variantPath of variantPaths) {
                      const entry = cachedFiles?.[variantPath];
                      if (
                        entry &&
                        isCached(postAwaitState, hashId, variantPath)
                      ) {
                        storeApi.dispatch(
                          filesTreeFileOpenedFromCache({ path: variantPath })
                        );
                        // An aborted background fileHistory can leave a loaded
                        // variant without metadata — re-request just that.
                        // ~base is never fetched by design.
                        if (
                          entry.metadata === null &&
                          !variantPath.endsWith(BASE_SUFFIX)
                        ) {
                          const revision = variantPath.endsWith(MINE_SUFFIX)
                            ? repository.statusRevision?.revisionLocal
                            : repository.statusRevision?.revisionMerged;
                          trackFileLoad(
                            storeApi.dispatch(
                              filesTreeLoadFileMetadata({
                                hashId,
                                path: variantPath,
                                repositoryPath: repository.repositoryPath,
                                filePath: mainKey,
                                ...(revision ? { revision } : {}),
                              })
                            )
                          );
                        }
                        continue;
                      }
                      fileLoads.push(
                        trackFileLoad(
                          storeApi.dispatch(
                            filesTreeLoadFile({
                              ...loadFileCommonArgs,
                              path: variantPath,
                              filePath: mainKey,
                            })
                          ),
                          contentKey(hashId, variantPath)
                        )
                      );
                    }

                    if (fileLoads.length > 0) {
                      loadedContent = true;
                      await Promise.all(fileLoads);
                      if (generation !== fileNavGeneration) {
                        releaseSelection(currentSelection);
                        return;
                      }
                    }

                    // Back up the original conflict content for text conflict resolution
                    if (!isBinary) {
                      await storeApi.dispatch(
                        initConflictFile({
                          repositoryId: repository.id,
                          filePath: path,
                        })
                      );
                      if (generation !== fileNavGeneration) {
                        releaseSelection(currentSelection);
                        return;
                      }

                      // Apply a pending whole-file resolution (e.g. bulk "resolve
                      // all with…") now that content is loaded, so the result panel
                      // reflects it. Skipped if already block-resolved or edited.
                      const submitFlow = storeApi.getState().submitFlow;
                      const pending =
                        submitFlow.conflictResolutions[repository.id]?.[path];
                      const hasBlocks =
                        submitFlow.blockConflictResolutions[repository.id]?.[
                          path
                        ];
                      if (
                        !hasBlocks &&
                        (pending === ConflictResolutionSide.OURS ||
                          pending === ConflictResolutionSide.THEIRS)
                      ) {
                        storeApi.dispatch(
                          setConflictResolution({
                            repositoryId: repository.id,
                            filePath: path,
                            resolution: pending,
                          })
                        );
                      } else if (
                        !hasBlocks &&
                        !pending &&
                        (statusFile.flagConflictMine ||
                          statusFile.flagConflictTheirs)
                      ) {
                        // Reflect a CLI pre-resolution (lore resolve --mine/--theirs)
                        // by accepting every block on the chosen side.
                        const conflict =
                          selectedFileConflictResolvedRowsSelector(
                            storeApi.getState()
                          );
                        const totalBlocks =
                          conflict?.conflictBlocks.length ?? 0;
                        if (totalBlocks > 0) {
                          storeApi.dispatch(
                            setAllBlockConflictResolutions({
                              repositoryId: repository.id,
                              filePath: path,
                              choice: statusFile.flagConflictMine
                                ? BlockResolutionChoice.ACCEPT_CURRENT
                                : BlockResolutionChoice.ACCEPT_INCOMING,
                              totalBlocks,
                            })
                          );
                        }
                      }
                    }
                  }

                  // Binary/image: no block UI, so seed the file-level toggle
                  // from a CLI pre-resolution (lore resolve --mine/--theirs).
                  if (isImage || isBinary) {
                    const submitFlow = storeApi.getState().submitFlow;
                    const pending =
                      submitFlow.conflictResolutions[repository.id]?.[path];
                    if (
                      !pending &&
                      (statusFile.flagConflictMine ||
                        statusFile.flagConflictTheirs)
                    ) {
                      storeApi.dispatch(
                        setConflictResolution({
                          repositoryId: repository.id,
                          filePath: path,
                          resolution: statusFile.flagConflictMine
                            ? ConflictResolutionSide.OURS
                            : ConflictResolutionSide.THEIRS,
                        })
                      );
                    }
                  }

                  // A missing main file is expected here (delete conflict),
                  // so the conflict flow has no failure outcome.
                  if (!loadedContent) currentSelection.op.cached();
                  settleSelection(currentSelection, "ok");
                } else if (isCached(state, hashId, `/${path}`)) {
                  storeApi.dispatch(
                    filesTreeFileOpenedFromCache({ path: `/${path}` })
                  );
                  currentSelection.op.cached();
                  settleSelection(currentSelection, "ok");
                } else {
                  const result = await trackFileLoad(
                    storeApi.dispatch(
                      filesTreeLoadFile({
                        ...loadFileCommonArgs,
                        path: `/${path}`,
                      })
                    ),
                    contentKey(hashId, `/${path}`)
                  );
                  if (filesTreeLoadFile.fulfilled.match(result)) {
                    settleSelection(currentSelection, "ok");
                  } else if (isFailedLoad(result)) {
                    settleSelection(currentSelection, "error");
                  }
                  if (generation !== fileNavGeneration) {
                    releaseSelection(currentSelection);
                    return;
                  }
                }

                if (fileBrowserMatch && repository.statusRevision?.branchName) {
                  lastFileBrowserPathByBranch[
                    lastPathKey(
                      repository.id,
                      repository.repositoryPath,
                      repository.statusRevision.branchName
                    )
                  ] = path;
                }
              }

              pathChunks.pop();
            }

            // Always re-list root ("") on navigation: revisionLocal advances
            // over a session (commits, sync, status reads) to a hashId whose
            // cached listing is missing or stale, and the selector reads
            // list[revisionLocal], so without this the tree renders empty until
            // reload. The "/" reducer merges results, preserving expansion.
            // For cached deep navigations also re-list the deepest chunk to keep
            // the current path expanded.
            const deepestChunk = pathChunks[pathChunks.length - 1];
            // The Changes tree can come straight from status, so its selected
            // file's ancestors might never have been opened in Workspace.
            const missingAncestors =
              submitFlowMatch &&
              pathChunks.length > 2 &&
              !childrenAt(fetchedTreeChunks, pathChunks[pathChunks.length - 2]);
            const chunksToFetch = missingAncestors
              ? []
              : fetchedTreeChunks?.length
                ? Array.from(new Set(["", deepestChunk]))
                : pathChunks;

            for (const chunk of chunksToFetch) {
              await storeApi.dispatch(
                filesTreeListDirectory({
                  hashId,
                  level: 0,
                  path: `/${chunk}`,
                  ...(operation ? { operation } : {}),
                })
              );
            }
            // The target may sit past the first page of an ancestor, where
            // the first-span listings above cannot graft it.
            const targetChunks = path.split("/").filter(Boolean);
            if (targetChunks.length > 0) {
              await storeApi.dispatch(
                filesTreeListDirectories({
                  hashId,
                  paths: missingAncestors
                    ? pathChunks.map((chunk) => "/" + chunk)
                    : [],
                  requiredPaths: targetChunks.map((_, i) =>
                    targetChunks.slice(0, i + 1).join("/")
                  ),
                  ...(operation ? { operation } : {}),
                })
              );
            }
            // A superseded run must not reach the saved-path push below — it
            // would navigate the user based on a location they already left.
            if (generation !== fileNavGeneration) {
              releaseSelection(selection);
              return;
            }

            if (fileBrowserMatch && !isPointingToFile) {
              const branchName = repository.statusRevision?.branchName;
              if (branchName) {
                const savedPath =
                  lastFileBrowserPathByBranch[
                    lastPathKey(
                      repository.id,
                      repository.repositoryPath,
                      branchName
                    )
                  ];
                if (savedPath) {
                  storeApi.dispatch(
                    push(
                      buildFileBrowserUrl(repository.id, branchName, savedPath)
                    )
                  );
                } else {
                  const rootNodes = storeApi.getState().filesTree.list[hashId];
                  const readme = rootNodes?.find(
                    (node) =>
                      node.type === "file" &&
                      /^readme(\.(md|txt|rst))?$/i.test(node.name)
                  );
                  if (readme) {
                    storeApi.dispatch(
                      push(
                        buildFileBrowserUrl(
                          repository.id,
                          branchName,
                          readme.relativePath
                        )
                      )
                    );
                  }
                }
              }
            }
          }
        }
      }
    }
  };
};
