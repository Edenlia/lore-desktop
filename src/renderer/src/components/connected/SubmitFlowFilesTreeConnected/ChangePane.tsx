// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import {
  ArrowDownIcon,
  ArrowUpIcon,
  ChevronDownDoubleIcon,
  ChevronUpDoubleIcon,
  LockIcon,
  LockOpenIcon,
  themeVars,
} from "@epicgames/eds-react";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { groupPaths, pickChange } from "./changeGroups";
import { FilesTree } from "../../FilesTree";

import type { ChangeGroup, Selection } from "./changeGroups";
import type { ChangeTreeActions } from "../../FilesTree";
import type { CssProps } from "@renderer/theme/styles";
import type { FsNode } from "@shared/fs";
import type { PointerEvent } from "react";

export interface PaneSelection extends Selection {
  pending: boolean;
}

interface Props {
  pending: boolean;
  flat: boolean;
  disabled: boolean;
  group: ChangeGroup;
  selection: PaneSelection;
  locked: ReadonlySet<string>;
  onPick: (selection: PaneSelection) => void;
  onMove: (paths: ReadonlySet<string>, pending: boolean) => void;
  onLock: (paths: ReadonlySet<string>, lock: boolean) => void;
  onPreview: (node: FsNode) => void;
  dropTarget: boolean;
  setDropTarget: (pending: boolean | null) => void;
}

const headerStyle: CssProps = {
  display: "flex",
  alignItems: "center",
  gap: 4,
  padding: "3px 6px",
  background: themeVars.color.background.fill.faint,
  borderRadius: 4,
  fontSize: 12,
  "& button": {
    background: "transparent",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    padding: 4,
    border: 0,
    color: "inherit",
    cursor: "pointer",
    borderRadius: 4,
  },
  "& button:enabled:hover": {
    background: themeVars.color.background.fill.subtle.hover,
    color: themeVars.color.foreground.accent,
  },
  "& button:disabled": { opacity: 0.32, cursor: "default" },
};

const empty: Selection = { paths: new Set(), anchor: null };

export function ChangePane({
  pending,
  flat,
  disabled,
  group,
  locked,
  selection,
  onPick,
  onMove,
  onLock,
  onPreview,
  dropTarget,
  setDropTarget,
}: Props) {
  const { t } = useTranslation();
  const [scroll, setScroll] = useState<HTMLDivElement | null>(null);
  const current = selection.pending === pending ? selection : empty;
  const selected = useMemo(() => {
    const paths = new Set<string>();
    let frozen = 0;
    for (const path of current.paths) {
      if (!group.paths.has(path)) continue;
      paths.add("/" + path);
      if (locked.has(path)) frozen++;
    }
    return { paths, frozen };
  }, [current, group, locked]);
  const count = selected.paths.size;
  const title = t(pending ? "submit.groups.pending" : "submit.groups.changes");
  const moveLabel = t(pending ? "submit.groups.remove" : "submit.groups.add");
  const allLabel = t(pending ? "submit.unstage.all" : "submit.stage.all");
  const lockLabel = t("submit.locks.lock");
  const unlockLabel = t("submit.locks.unlock");
  const drag = useRef<{
    id: number;
    x: number;
    y: number;
    source: PaneSelection;
    active: boolean;
  } | null>(null);
  const suppressClick = useRef(false);
  const selectedRef = useRef(current);
  useLayoutEffect(() => {
    selectedRef.current = current;
  });
  const beforeDoubleClick = useRef<Selection | null>(null);

  // A native double click sends two clicks first. Keep the batch that the
  // first click would otherwise collapse, without delaying ordinary previews.
  const actions = useMemo<ChangeTreeActions>(() => {
    function batch(node: FsNode, previous: Selection) {
      const own = groupPaths(node, group, flat);
      return own.size && Array.from(own).every((p) => previous.paths.has(p))
        ? previous.paths
        : own;
    }
    return {
      flat,
      locked,
      onPick(node, event, rows) {
        if (event.detail === 1) beforeDoubleClick.current = selectedRef.current;
        onPick({
          pending,
          ...pickChange(selectedRef.current, node, group, flat, rows, event),
        });
      },
      onMove(node) {
        const paths = batch(
          node,
          beforeDoubleClick.current ?? selectedRef.current
        );
        beforeDoubleClick.current = null;
        onMove(paths, !pending);
      },
      onPointerDown(node, event) {
        if (
          event.button !== 0 ||
          disabled ||
          (event.target as HTMLElement).closest("button, input, a")
        )
          return;
        suppressClick.current = false;
        const paths = batch(node, selectedRef.current);
        if (!paths.size) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = {
          id: event.pointerId,
          x: event.clientX,
          y: event.clientY,
          active: false,
          source: { pending, paths, anchor: node.relativePath },
        };
      },
    };
  }, [flat, locked, disabled, pending, group, onMove, onPick]);

  function stopDrag() {
    drag.current = null;
    setDropTarget(null);
  }

  // A quick release can arrive before Chromium initiates native drag/drop.
  // Capture the row locally and resolve the drop from the release coordinates.
  function trackPointer(event: PointerEvent, release: boolean) {
    const moving = drag.current;
    if (!moving || moving.id !== event.pointerId) return;
    if (
      !moving.active &&
      Math.hypot(event.clientX - moving.x, event.clientY - moving.y) >= 5
    ) {
      moving.active = true;
      suppressClick.current = true;
      onPick(moving.source);
    }
    if (!moving.active) {
      if (release) stopDrag();
      return;
    }
    const target = document
      .elementFromPoint(event.clientX, event.clientY)
      ?.closest("[data-change-pane]");
    const valid = target?.getAttribute("data-change-pane") === String(!pending);
    if (!release) {
      setDropTarget(valid ? !pending : null);
      return;
    }
    stopDrag();
    if (valid) onMove(moving.source.paths, !pending);
  }

  return (
    <section
      aria-label={title}
      css={{
        height: "100%",
        minHeight: 0,
        display: "flex",
        flexDirection: "column",
        borderRadius: 5,
        boxShadow: dropTarget
          ? "inset 0 0 0 2px " + themeVars.color.foreground.accent
          : undefined,
        background: dropTarget
          ? themeVars.color.background.fill.subtle.hover
          : undefined,
      }}
      data-change-pane={String(pending)}
      onPointerMove={(event) => trackPointer(event, false)}
      onPointerUp={(event) => trackPointer(event, true)}
      onPointerCancel={stopDrag}
      onLostPointerCapture={stopDrag}
      onClickCapture={(event) => {
        if (suppressClick.current) {
          suppressClick.current = false;
          event.stopPropagation();
        }
      }}
      onPointerDownCapture={() => {
        suppressClick.current = false;
      }}
      onKeyDown={(event) => {
        if (
          (event.ctrlKey || event.metaKey) &&
          event.key.toLowerCase() === "a"
        ) {
          event.preventDefault();
          onPick({ pending, paths: group.paths, anchor: current.anchor });
        } else if (event.key === "Escape") {
          stopDrag();
          onPick({ pending, ...empty });
        }
      }}
    >
      <div
        css={headerStyle}
        title={disabled ? t("submit.stage.commitInProgress") : undefined}
      >
        <strong css={{ whiteSpace: "nowrap" }}>{title}</strong>
        <span css={{ opacity: 0.72 }}>{group.paths.size}</span>
        <span
          css={{
            flex: 1,
            color: themeVars.color.foreground.accent,
            overflow: "hidden",
            whiteSpace: "nowrap",
            textOverflow: "ellipsis",
          }}
        >
          {count > 0 && t("submit.groups.selected", { count })}
        </span>
        <button
          type="button"
          aria-label={lockLabel}
          title={lockLabel}
          disabled={disabled || count === selected.frozen}
          onClick={() => onLock(current.paths, true)}
        >
          <LockIcon size={16} />
        </button>
        <button
          type="button"
          aria-label={unlockLabel}
          title={unlockLabel}
          disabled={disabled || !selected.frozen}
          onClick={() => onLock(current.paths, false)}
        >
          <LockOpenIcon size={16} />
        </button>
        <span
          css={{
            height: 14,
            borderLeft: "1px solid " + themeVars.color.border.subtle,
          }}
        />
        <button
          type="button"
          aria-label={moveLabel}
          title={moveLabel}
          disabled={disabled || count === selected.frozen}
          onClick={() => onMove(current.paths, !pending)}
        >
          {pending ? <ArrowUpIcon size={16} /> : <ArrowDownIcon size={16} />}
        </button>
        <button
          type="button"
          aria-label={allLabel}
          title={allLabel}
          disabled={disabled || !group.paths.size}
          onClick={() => onMove(group.paths, !pending)}
        >
          {pending ? (
            <ChevronUpDoubleIcon size={16} />
          ) : (
            <ChevronDownDoubleIcon size={16} />
          )}
        </button>
      </div>
      <div
        ref={setScroll}
        css={{
          overflowY: "auto",
          overflowX: "hidden",
          flex: 1,
          minHeight: 0,
          paddingBlock: 2,
        }}
      >
        {group.nodes.length ? (
          <FilesTree
            tree={group.nodes}
            multiSelectedFilePaths={selected.paths}
            scrollElement={scroll}
            onFileClick={onPreview}
            changeActions={actions}
            selectionDisabled={disabled}
            expandedByDefault
          />
        ) : (
          <div
            css={{
              display: "grid",
              height: "100%",
              placeItems: "center",
              opacity: 0.65,
              fontSize: 12,
              textAlign: "center",
            }}
          >
            {t(pending ? "submit.groups.drop" : "submit.groups.empty")}
          </div>
        )}
      </div>
    </section>
  );
}
