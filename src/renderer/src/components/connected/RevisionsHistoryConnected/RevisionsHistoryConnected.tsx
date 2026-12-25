// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import { ProgressIndicator, Text } from "@epicgames/eds-react";
import { RevisionHistoryItem } from "@renderer/components/RevisionHistoryItem";
import { HistoryPanel } from "@renderer/components/RevisionHistoryItem/HistoryPanel";
import { RevisionDetails } from "@renderer/components/RevisionHistoryItem/RevisionDetails";
import {
  REVISION_COLUMNS_NARROW,
  REVISION_COLUMNS_WIDE,
  REVISION_TITLE_COLUMN,
  revisionsNarrowQuery,
} from "@renderer/components/RevisionHistoryItem/revisionGridColumns";
import { openOperation } from "@renderer/observability/operation";
import { toOperationRef } from "@renderer/observability/operationRefs";
import {
  RowCommitContext,
  RowCommitItem,
} from "@renderer/observability/RowCommitItem";
import { useFirstVisible } from "@renderer/observability/useFirstVisible";
import { loreRevisionHistory } from "@renderer/state/actions/loreRevisionHistory";
import { useAppDispatch, useAppSelector } from "@renderer/state/hooks";
import { anyRevisionFetchUnconfirmed } from "@renderer/state/middlewares/anyRevisionFetchUnconfirmed";
import { revisionFetchOutcome } from "@renderer/state/middlewares/refreshRevisionsMiddleware";
import { branchNameByIdSelector } from "@renderer/state/selectors/branchNameByIdSelector";
import { lastLoadedRepositoryRevisionsSelector } from "@renderer/state/selectors/lastLoadedRepositoryRevisionsSelector";
import {
  lastLoadedRepositoryBranchIdSelector,
  lastLoadedRepositoryIdSelector,
  lastLoadedRepositoryIsLocalOnlySelector,
  lastLoadedRepositoryLocalIdentitySelector,
  lastLoadedRepositoryRepositoryPathSelector,
  lastLoadedRepositoryRevisionSelector,
} from "@renderer/state/selectors/lastLoadedRepositorySelector";
import { revisionsHistoryBranchPointUserSelector } from "@renderer/state/selectors/revisionsHistoryBranchPointUserSelector";
import { revisionsHistorySelectedBranchIdSelector } from "@renderer/state/selectors/revisionsHistorySelectedBranchIdSelector";
import { revisionsIsLoadingFirstPageSelector } from "@renderer/state/selectors/revisionsIsLoadingFirstPageSelector";
import { revisionsIsLoadingMoreSelector } from "@renderer/state/selectors/revisionsIsLoadingMoreSelector";
import {
  markBranchRevisionsStale,
  pruneStaleBranchRevisions,
} from "@renderer/state/slices/revisionsSlice";
import { spacing } from "@renderer/theme/spacing";
import { createInFlightDeduper } from "@renderer/utils/inFlightDeduper";
import { cancelReads } from "@renderer/utils/loreReadCancellation";
import {
  useContext,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { Virtualizer } from "virtua";

import type { LoreRevisionHistoryEntryEventData } from "@lore-vcs/sdk/types/events";
import type { OperationHandle } from "@renderer/observability/operation";
import type { FileRevision } from "@renderer/state/actions/revisionFileHistory";
import type { CssProps } from "@renderer/theme/styles";

const walkKey = (
  repositoryId: string,
  branch: string | null | undefined,
  fromRevision: string | undefined,
  location: "local" | "remote"
) => JSON.stringify([repositoryId, branch ?? null, fromRevision, location]);

const REVISIONS_LIST_ROW_SIZE = 32;
const LOAD_MORE_THRESHOLD_PX = 300;
// Wrapper top margin (8px) + the non-virtualized column-header row.
const LIST_START_MARGIN = 8 + REVISIONS_LIST_ROW_SIZE;

const revisionsHistoryWrapperStyle: CssProps = {
  display: "flex",
  position: "relative",
  flexDirection: "column",
  margin: spacing(2, 0),
};
const revisionsContentWrapperStyle: CssProps = {
  height: "100%",
  marginLeft: spacing(4.5),
};
const revisionsHistoryGridStyle: CssProps = {
  position: "relative",
  display: "grid",
  width: "100%",
  // Explicit full-width column; without it the child lands in an auto
  // (content-sized) column and the list shrinks to fit.
  gridTemplateColumns: "minmax(0, 1fr)",
  gridAutoRows: `minmax(${REVISIONS_LIST_ROW_SIZE}px, auto)`,
  gridAutoFlow: "row",
  alignItems: "center",
};
const revisionItemRowStyle: CssProps = {
  display: "grid",
  gridTemplateColumns: `20px 24px ${REVISION_TITLE_COLUMN} ${REVISION_COLUMNS_WIDE}`,
  [revisionsNarrowQuery]: {
    gridTemplateColumns: `20px 24px ${REVISION_TITLE_COLUMN} ${REVISION_COLUMNS_NARROW}`,
  },
  gridAutoRows: `${REVISIONS_LIST_ROW_SIZE}px`,
  columnGap: spacing(4),
  alignItems: "center",
  position: "relative",
  width: "100%",
};
const switchingPlaceholderStyle: CssProps = {
  padding: spacing(2, 0),
};

const loadingPlaceholderStyle: CssProps = {
  ...switchingPlaceholderStyle,
  display: "flex",
  alignItems: "center",
  gap: spacing(1.5),
};
export interface IRevisionsHistoryConnectedProps {
  fileRevisions?: FileRevision[];
  scrollElement?: HTMLDivElement | null;
}

export const RevisionsHistoryConnected = ({
  scrollElement,
  fileRevisions,
}: IRevisionsHistoryConnectedProps) => {
  const { t } = useTranslation();
  const dispatch = useAppDispatch();

  const repositoryId = useAppSelector(lastLoadedRepositoryIdSelector);
  const repositoryPath = useAppSelector(
    lastLoadedRepositoryRepositoryPathSelector
  );
  const isLocalOnly = useAppSelector(lastLoadedRepositoryIsLocalOnlySelector);
  const localIdentity = useAppSelector(
    lastLoadedRepositoryLocalIdentitySelector
  );
  const currentRevision = useAppSelector(lastLoadedRepositoryRevisionSelector);
  const currentBranchId = useAppSelector(lastLoadedRepositoryBranchIdSelector);
  const selectedRevisionsBranchId = useAppSelector(
    revisionsHistorySelectedBranchIdSelector
  );
  const branchRevisions = useAppSelector(lastLoadedRepositoryRevisionsSelector);
  const revisions = fileRevisions ?? branchRevisions;
  const filtered = Boolean(fileRevisions);
  const oldestBranchId = revisions[revisions.length - 1]?.metadata.branch;
  const branchPointBranchName = useAppSelector((state) =>
    oldestBranchId && oldestBranchId !== selectedRevisionsBranchId
      ? branchNameByIdSelector(state, oldestBranchId)
      : undefined
  );
  const isLoadingFirstPage = useAppSelector(
    revisionsIsLoadingFirstPageSelector
  );
  const branchPointUser = useAppSelector(
    revisionsHistoryBranchPointUserSelector
  );
  const isLoadingMore = useAppSelector(revisionsIsLoadingMoreSelector);
  const isSwitchingBranch = useAppSelector(
    (state) => state.branches.isSwitchingBranch
  );
  const [selectedRevision, setSelectedRevision] = useState<string | null>(null);
  // Load-more pages extend this list rather than open one of their own.
  const [historyOperation, setHistoryOperation] = useState<OperationHandle>();
  const [landedOperation, setLandedOperation] = useState<OperationHandle>();
  const [rowsRenderedFor, setRowsRenderedFor] = useState<OperationHandle>();
  // Stale rows stay mounted through a refetch; the new callback identity makes
  // every mounted row report again once the result has landed.
  const onRowCommit = useMemo(
    () =>
      landedOperation ? () => setRowsRenderedFor(landedOperation) : undefined,
    [landedOperation]
  );
  const resultLanded =
    !!historyOperation && landedOperation === historyOperation;
  useFirstVisible(
    historyOperation,
    resultLanded &&
      (rowsRenderedFor === historyOperation || revisions.length === 0)
  );

  // Mirrored during render rather than in an effect: Virtualizer resolves
  // scrollRef once on mount and never retries, so a ref still empty at that
  // point leaves it attached to no scroller, rendering zero rows forever.
  // Assigning a prop-derived element is idempotent, so a discarded render
  // cannot corrupt it.
  const scrollRef = useRef<HTMLDivElement>(null);
  scrollRef.current = scrollElement ?? null;

  // Refs to avoid stale closures in the scroll handler without re-adding listener
  const isLoadingMoreRef = useRef(isLoadingMore);
  const revisionsRef = useRef(revisions);
  const repositoryRef = useRef<{
    id: string;
    repositoryPath: string;
    isLocalOnly?: boolean;
  } | null>(null);
  const selectedBranchIdRef = useRef(selectedRevisionsBranchId);
  const isSwitchingBranchRef = useRef(isSwitchingBranch);
  useLayoutEffect(() => {
    isLoadingMoreRef.current = isLoadingMore;
    isSwitchingBranchRef.current = isSwitchingBranch;
    revisionsRef.current = revisions;
    repositoryRef.current =
      repositoryId && repositoryPath
        ? { id: repositoryId, repositoryPath, isLocalOnly }
        : null;
    selectedBranchIdRef.current = selectedRevisionsBranchId;
  });
  // One walk per (branch, fromRevision, location): a remote walk takes ~8 s on
  // a large repo, so a repeat trigger must join it, not start another.
  const walks = useRef(createInFlightDeduper()).current;

  // Tracks the fromRevision of the last dispatched load-more to prevent
  // re-firing before new data arrives (user may still be near the bottom after a load)
  const lastDispatchedFromRevisionRef = useRef<string | null>(null);

  const currentRevisionIndex = useMemo(
    () => revisions.findIndex((r) => r.revision === currentRevision),
    [revisions, currentRevision]
  );

  // Revision numbers that appear more than once are local↔remote conflict pairs.
  const conflictingRevisionNumbers = useMemo(() => {
    const counts: Record<number, number> = Object.create(null);
    for (const rev of revisions) {
      counts[rev.revisionNumber] = (counts[rev.revisionNumber] ?? 0) + 1;
    }
    const conflicting = new Set<number>();
    for (const rev of revisions) {
      if (counts[rev.revisionNumber] > 1) conflicting.add(rev.revisionNumber);
    }
    return conflicting;
  }, [revisions]);

  useLayoutEffect(() => {
    // Mid-switch the selected branch is only the optimistic target and the
    // switch has already cancelled revision reads; fetch once it settles.
    if (
      filtered ||
      isSwitchingBranch ||
      !repositoryId ||
      !repositoryPath ||
      !selectedRevisionsBranchId ||
      !currentBranchId
    ) {
      return;
    }

    let cancelled = false;
    const branchId = selectedRevisionsBranchId;
    const operation = openOperation("historyList", "user");
    const operationRef = toOperationRef(operation);
    setHistoryOperation(operation);

    // Reset pagination cursor when switching repository or branch.
    lastDispatchedFromRevisionRef.current = null;
    // Mark stale instead of clearing so the list stays populated during the
    // refetch; stale-only entries are pruned once both fetches complete.
    dispatch(markBranchRevisionsStale({ repositoryId, branchId }));

    const fetches = [
      dispatch(
        loreRevisionHistory({
          globalArgs: {
            local: true,
            remote: false,
          },
          repositoryId,
          branch: branchId,
          path: repositoryPath,
          onlyBranch: true,
          // Bypass the renderer-side result cache so entries re-stream and
          // repopulate the stale bucket (in-flight dedup still applies).
          force: true,
          // Toast only, and only if slow: local reads are usually instant,
          // and the page's loading bar stays reserved for the remote read.
          showDeferredProgress: true,
          surface: "revisionsPage",
          operation: operationRef,
        })
      ),
    ];
    // Local-only repos have no remote; skip the remote fetch (fails on localhost).
    if (!isLocalOnly) {
      fetches.push(
        dispatch(
          loreRevisionHistory({
            globalArgs: {
              local: false,
              remote: true,
            },
            repositoryId,
            branch: branchId,
            path: repositoryPath,
            showProgress: true,
            onlyBranch: true,
            force: true,
            surface: "revisionsPage",
            operation: operationRef,
          })
        )
      );
    }

    void Promise.allSettled(fetches).then((results) => {
      // Settled even after a dep change, so it is never left open.
      const outcome = revisionFetchOutcome(results);
      if (outcome === "ok") operation.settleWhenVisible("ok");
      else operation.settle(outcome);
      // On dep change or unmount the old effect's promises still settle;
      // pruning for the now-stale branch would delete valid entries.
      if (cancelled) return;
      if (!anyRevisionFetchUnconfirmed(results)) {
        dispatch(pruneStaleBranchRevisions({ repositoryId, branchId }));
      }
      if (outcome === "ok") setLandedOperation(operation);
    });

    return () => {
      cancelled = true;
    };
    // currentBranchId excluded: a repo branch change must not clear the viewed
    // list (see refetchCadence test). isLocalOnly is immutable per repo.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    filtered,
    dispatch,
    repositoryId,
    repositoryPath,
    selectedRevisionsBranchId,
    isSwitchingBranch,
  ]);

  const loadMoreIfNearBottom = useCallback(() => {
    // The switch cancels in-flight reads, ending isLoadingMore while the short
    // placeholder leaves the scroller "near the bottom"; paging the old
    // branch's revisions then would undo that cancel.
    if (
      filtered ||
      isLoadingMoreRef.current ||
      isSwitchingBranchRef.current ||
      !scrollElement
    )
      return;

    const repo = repositoryRef.current;
    const currentRevisions = revisionsRef.current;
    if (!repo || currentRevisions.length === 0) return;

    const { scrollTop, scrollHeight, clientHeight } = scrollElement;
    if (scrollHeight - scrollTop - clientHeight > LOAD_MORE_THRESHOLD_PX)
      return;

    // Stop paginating at the fork point. onlyBranch includes the branch-point
    // revision, which belongs to the parent branch. Loading more from there
    // (a revision on a different branch) would walk the parent's full history,
    // so once the oldest loaded revision is no longer on the selected branch
    // there is nothing left of this branch's own history to fetch.
    const oldest = currentRevisions[currentRevisions.length - 1];
    const selectedBranchId = selectedBranchIdRef.current;
    if (selectedBranchId && oldest.metadata.branch !== selectedBranchId) {
      return;
    }

    const fromRevision = oldest.revision;
    if (fromRevision === lastDispatchedFromRevisionRef.current) return;
    lastDispatchedFromRevisionRef.current = fromRevision;

    void walks.run(
      walkKey(repo.id, selectedBranchId, fromRevision, "local"),
      () =>
        dispatch(
          loreRevisionHistory({
            globalArgs: { local: true },
            repositoryId: repo.id,
            path: repo.repositoryPath,
            fromRevision,
            force: true,
            showDeferredProgress: true,
            onlyBranch: true,
            surface: "revisionsPage",
          })
        )
    );
    // Local-only repos have no remote; skip the remote fetch (fails on localhost).
    if (!repo.isLocalOnly) {
      void walks.run(
        walkKey(repo.id, selectedBranchId, fromRevision, "remote"),
        () =>
          dispatch(
            loreRevisionHistory({
              globalArgs: { remote: true },
              repositoryId: repo.id,
              path: repo.repositoryPath,
              fromRevision,
              force: true,
              showProgress: true,
              onlyBranch: true,
              surface: "revisionsPage",
            })
          )
      );
    }
  }, [filtered, scrollElement, dispatch, walks]);

  useEffect(() => {
    if (!scrollElement) return;
    scrollElement.addEventListener("scroll", loadMoreIfNearBottom, {
      passive: true,
    });
    return () => {
      scrollElement.removeEventListener("scroll", loadMoreIfNearBottom);
    };
  }, [scrollElement, loadMoreIfNearBottom]);

  // Cancels on tab leave (unmount). Backstops revisionsNavigationMiddleware,
  // which cancels on LOCATION_CHANGE before React commits the unmount — a
  // scroll task in that gap can dispatch a load-more nothing else cancels.
  // Repo switches while the Revisions route stays mounted are covered by
  // loreLoadRepository's cross-repo cancelReads("revisionHistory", isOtherRepository).
  useEffect(() => {
    // Clearing a file filter mounts the branch list before this cleanup runs.
    // The filtered list owns no branch reads and must not cancel the new one.
    if (filtered) return;
    return () => {
      cancelReads(
        "revisionHistory",
        (read) => read.surface === "revisionsPage"
      );
    };
  }, [filtered]);

  // When a batch finishes loading, check if the user is still near the bottom
  // and proactively trigger the next batch without requiring another scroll.
  const prevIsLoadingMoreRef = useRef(false);
  useEffect(() => {
    const wasLoading = prevIsLoadingMoreRef.current;
    prevIsLoadingMoreRef.current = isLoadingMore;
    if (wasLoading && !isLoadingMore) {
      loadMoreIfNearBottom();
    }
  }, [isLoadingMore, loadMoreIfNearBottom]);

  const historyPanel = useContext(HistoryPanel);
  const usePanel = Boolean(historyPanel);
  const onRevisionClick = useCallback(
    (revision: LoreRevisionHistoryEntryEventData) => {
      setSelectedRevision((old) =>
        !usePanel && old === revision.revision ? null : revision.revision
      );
    },
    [usePanel]
  );

  const query = historyPanel?.query;
  const visible = useMemo(
    () =>
      query
        ? revisions.filter(({ metadata, revision, revisionNumber }) =>
            [
              metadata.title,
              metadata.message,
              metadata["created-by-username"],
              metadata["merged-by-username"],
              metadata["committed-by-username"],
              revision,
              revisionNumber,
            ]
              .join(" ")
              .toLowerCase()
              .includes(query)
          )
        : revisions,
    [query, revisions]
  );
  const chosen = visible.find((item) => item.revision === selectedRevision);
  const selected =
    historyPanel && !isSwitchingBranch
      ? (chosen ??
        visible.find(
          (item) =>
            filtered ||
            !selectedRevisionsBranchId ||
            item.metadata.branch === selectedRevisionsBranchId
        ))
      : undefined;

  // No-op: the branch-point row is not expandable/selectable.
  const onBranchPointClick = useCallback(() => {}, []);

  return (
    <RowCommitContext.Provider value={onRowCommit}>
      {historyPanel?.panel &&
        selected &&
        createPortal(
          <RevisionDetails
            revision={selected}
            filePath={
              fileRevisions?.find((row) => row.revision === selected.revision)
                ?.path
            }
          />,
          historyPanel.panel
        )}
      <div css={revisionsHistoryWrapperStyle}>
        <div css={revisionItemRowStyle}>
          <div />
          <div />
          <Text variant="listMD" color="secondary">
            {t("revisions.header.revision")}
          </Text>
          <Text variant="listMD" color="secondary">
            {t("revisions.header.user")}
          </Text>
          <Text variant="listMD" color="secondary">
            {t("revisions.header.date")}
          </Text>
          <Text variant="listMD" color="secondary">
            {t("revisions.header.number")}
          </Text>
          <Text variant="listMD" color="secondary">
            {t("revisions.header.revision-id")}
          </Text>
        </div>
        <div css={revisionsHistoryGridStyle}>
          <div css={revisionsContentWrapperStyle}>
            {isSwitchingBranch && (
              <div role="status" css={switchingPlaceholderStyle}>
                <Text variant="listMD" color="secondary">
                  {t("revisions.switchingBranch")}
                </Text>
              </div>
            )}
            {isLoadingFirstPage &&
              !isSwitchingBranch &&
              revisions.length === 0 && (
                <div role="status" css={loadingPlaceholderStyle}>
                  <ProgressIndicator
                    variant="circular"
                    aria-label={t("revisions.loading")}
                  />
                  <Text variant="listMD" color="secondary">
                    {t("revisions.loading")}
                  </Text>
                </div>
              )}
            {/* Withheld until the scroll container exists: Virtualizer binds
                to scrollRef once on mount, so mounting it earlier attaches it
                to nothing and the list stays permanently empty. */}
            {scrollElement && !isSwitchingBranch && (
              <Virtualizer
                scrollRef={scrollRef}
                startMargin={LIST_START_MARGIN}
                itemSize={REVISIONS_LIST_ROW_SIZE}
                item={RowCommitItem}
              >
                {visible.map((item, index) => {
                  const isFirst = index === 0;
                  const isLast = index === visible.length - 1;
                  const isSelected =
                    (selected?.revision ?? selectedRevision) === item.revision;
                  const isCurrent = item.revision === currentRevision;

                  const originalIndex = query ? revisions.indexOf(item) : index;
                  const isNewerThanCurrent =
                    (!filtered && currentRevisionIndex === -1) ||
                    (currentRevisionIndex > 0 &&
                      originalIndex < currentRevisionIndex);

                  // onlyBranch includes the fork revision, which is on the parent
                  // branch; render it as the static "branched from" row.
                  const isBranchPoint = Boolean(
                    !filtered &&
                    selectedRevisionsBranchId &&
                    item.metadata.branch !== selectedRevisionsBranchId
                  );

                  return (
                    <RevisionHistoryItem
                      key={item.revision}
                      isFirst={isFirst}
                      isLast={isLast}
                      isSelected={isSelected}
                      details={
                        historyPanel
                          ? null
                          : isSelected && (
                              <RevisionDetails
                                revision={item}
                                filePath={fileRevisions?.[index]?.path}
                              />
                            )
                      }
                      isCurrent={isCurrent}
                      isNewerThanCurrent={isNewerThanCurrent}
                      isConflicting={
                        !isBranchPoint &&
                        conflictingRevisionNumbers.has(item.revisionNumber)
                      }
                      isBranchPoint={isBranchPoint}
                      branchPointBranchName={
                        isBranchPoint ? branchPointBranchName : undefined
                      }
                      branchPointUser={
                        isBranchPoint ? branchPointUser : undefined
                      }
                      isLocalOnly={isLocalOnly}
                      localIdentity={localIdentity}
                      revision={item}
                      onClick={
                        isBranchPoint ? onBranchPointClick : onRevisionClick
                      }
                      metadata={item.metadata}
                    />
                  );
                })}
              </Virtualizer>
            )}
          </div>
        </div>
      </div>
    </RowCommitContext.Provider>
  );
};
