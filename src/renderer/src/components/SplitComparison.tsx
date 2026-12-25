// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import { themeVars } from "@epicgames/eds-react";
import { lineToRoot } from "@renderer/utils/highlight/highlightToHastLines";
import {
  blockHeightHint,
  rowBlocks,
  textBlocks,
} from "@renderer/utils/longLines";
import { toJsxRuntime } from "hast-util-to-jsx-runtime";
import { Fragment, useMemo, useRef, useState, useLayoutEffect } from "react";
import { jsx, jsxs } from "react/jsx-runtime";
import { useTranslation } from "react-i18next";
import { Virtualizer, type VirtualizerHandle } from "virtua";

import type { RowItem } from "@renderer/state/selectors/lastLoadedRepositoryFileTreeSelectedFileSelector";

type Line = string | RowItem;
type Cell = { number: number; line: Line };
type Pair = { left?: Cell; right?: Cell; changed: boolean };
export function alignLines(lines: Line[]) {
  const pairs: Pair[] = [];
  let left = 0,
    right = 0,
    start = 0,
    end = 0;
  for (const line of lines) {
    if (typeof line === "string" && line.startsWith("@@")) {
      const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (hunk) {
        left = Number(hunk[1]) - 1;
        right = Number(hunk[2]) - 1;
        pairs.push({
          changed: false,
          left: { number: 0, line },
          right: { number: 0, line },
        });
        start = end = pairs.length;
        continue;
      }
    }
    const removed =
      typeof line === "string" ? line.startsWith("-") : line.kind === "deleted";
    const added =
      typeof line === "string"
        ? line.startsWith("+")
        : line.kind === "line" && line.isInsert;
    const value = typeof line === "string" ? line.slice(1) : line;
    if (removed) {
      pairs.push({ changed: true, left: { number: ++left, line: value } });
      end = pairs.length;
    } else if (added) {
      const cell = { number: ++right, line: value };
      if (start < end) pairs[start++].right = cell;
      else {
        pairs.push({ changed: true, right: cell });
        start = end = pairs.length;
      }
    } else {
      pairs.push({
        changed: false,
        left: { number: ++left, line: value },
        right: { number: ++right, line: value },
      });
      start = end = pairs.length;
    }
  }
  return pairs;
}

function cellContent(cell?: Cell) {
  if (!cell) return null;
  return (
    <>
      <span
        css={{
          display: "inline-block",
          minWidth: "5ch",
          textAlign: "right",
          marginRight: 12,
          opacity: 0.55,
          userSelect: "none",
        }}
      >
        {cell.number || ""}
      </span>
      {typeof cell.line === "string"
        ? cell.line
        : toJsxRuntime(lineToRoot(cell.line.hast), { Fragment, jsx, jsxs })}
    </>
  );
}
type DisplayRow = Pair | { hidden: number; start: number };
export function comparisonRows(
  pairs: Pair[],
  split: boolean,
  fold: boolean,
  expanded: number[]
) {
  const rows: DisplayRow[] = [];
  const jumps: number[] = [];
  for (let i = 0; i < pairs.length; ) {
    const start = i;
    const changed = pairs[i].changed;
    while (i < pairs.length && pairs[i].changed === changed) i++;
    if (changed) {
      jumps.push(rows.length);
      if (!split) {
        for (let j = start; j < i; j++)
          if (pairs[j].left) rows.push({ left: pairs[j].left, changed: true });
        for (let j = start; j < i; j++)
          if (pairs[j].right)
            rows.push({ right: pairs[j].right, changed: true });
        continue;
      }
    } else if (
      fold &&
      (start > 0 || i < pairs.length) &&
      !expanded.includes(start)
    ) {
      const from = start + (start === 0 ? 0 : 3);
      const to = i - (i === pairs.length ? 0 : 3);
      if (to - from > 1) {
        for (let j = start; j < from; j++) rows.push(pairs[j]);
        rows.push({ hidden: to - from, start });
        for (let j = to; j < i; j++) rows.push(pairs[j]);
        continue;
      }
    }
    for (let j = start; j < i; j++) rows.push(pairs[j]);
  }
  return { rows, jumps };
}

// Fold and align original line numbers first. A continuation is visual only:
// it must not become a new change or shift the next-change target.
export function windowComparison({
  rows,
  jumps,
}: ReturnType<typeof comparisonRows>) {
  let result: DisplayRow[] | undefined;
  let nextJump = 0;
  const targets: number[] = [];
  const blocks = (cell?: Cell) =>
    cell &&
    (typeof cell.line === "string"
      ? textBlocks(cell.line)
      : rowBlocks(cell.line));
  const part = (
    cell: Cell | undefined,
    parts: string[] | undefined,
    i: number
  ) => {
    if (!cell || !parts) return i === 0 ? cell : undefined;
    return i < parts.length
      ? { number: i ? 0 : cell.number, line: parts[i] }
      : undefined;
  };
  for (let i = 0; i < rows.length; i++) {
    if (i === jumps[nextJump]) {
      targets.push(result?.length ?? i);
      nextJump++;
    }
    const row = rows[i];
    if ("hidden" in row) {
      result?.push(row);
      continue;
    }
    const left = blocks(row.left);
    const right = row.left?.line === row.right?.line ? left : blocks(row.right);
    if (!left && !right) {
      result?.push(row);
      continue;
    }
    result ??= rows.slice(0, i);
    const count = Math.max(left?.length ?? 0, right?.length ?? 0);
    for (let j = 0; j < count; j++) {
      result.push({
        changed: row.changed,
        left: part(row.left, left, j),
        right: part(row.right, right, j),
      });
    }
  }
  return result
    ? { rows: result, jumps: targets, wrapped: true }
    : { rows, jumps, wrapped: false };
}

export function SplitComparison({
  lines,
  left,
  right,
  base,
  target,
}: {
  lines: Line[];
  left: string;
  right: string;
  base?: string;
  target?: string;
}) {
  const { t } = useTranslation();
  const [split, setSplit] = useState(true);
  const [fold, setFold] = useState(false);
  const [expanded, setExpanded] = useState<number[]>([]);
  const [active, setActive] = useState(-1);
  const ref = useRef<VirtualizerHandle>(null);
  const pairs = useMemo(() => alignLines(lines), [lines]);
  const { rows, jumps, wrapped } = useMemo(
    () => windowComparison(comparisonRows(pairs, split, fold, expanded)),
    [pairs, split, fold, expanded]
  );
  // The placeholder mounts with no lines. virtua reads the estimate only
  // on mount, so reset its measurements when the real block size arrives.
  const itemSize = wrapped
    ? blockHeightHint(pairs.length, rows.length, split)
    : 21;
  const current = active < jumps.length ? active : -1;
  useLayoutEffect(() => {
    if (current >= 0)
      ref.current?.scrollToIndex(jumps[current], { align: "center" });
  }, [current, jumps]);
  const move = (delta: number) => {
    const next =
      current < 0
        ? delta > 0
          ? 0
          : jumps.length - 1
        : (current + delta + jumps.length) % jumps.length;
    if (next === current)
      ref.current?.scrollToIndex(jumps[next], { align: "center" });
    else setActive(next);
  };
  const border = "1px solid " + themeVars.color.border.subtle;
  const accent = themeVars.color.foreground.accent;
  const columns = "repeat(2,minmax(0,1fr))";
  const removed = "rgba(238,65,75,.19)";
  const added = "rgba(35,181,95,.19)";
  return (
    <div
      css={{
        height: "100%",
        display: "flex",
        flexDirection: "column",
        minHeight: 0,
        fontSize: 12,
      }}
    >
      <div
        css={{
          display: "flex",
          alignItems: "center",
          gap: 4,
          padding: "5px 8px",
          borderBottom: border,
          flexWrap: "wrap",
          "& button": {
            cursor: "pointer",
            font: "inherit",
            color: "inherit",
            border,
            borderRadius: 5,
            background: "transparent",
            padding: "4px 9px",
            "&:hover:not(:disabled)": {
              background: themeVars.color.neutral[300],
            },
            "&:disabled": { opacity: 0.4, cursor: "default" },
            "&[aria-pressed=true]": {
              color: accent,
              borderColor: accent,
              background: "rgba(64,154,238,.11)",
            },
          },
        }}
      >
        <button
          type="button"
          aria-pressed={!split}
          onClick={() => setSplit(false)}
        >
          {t("compare.inline")}
        </button>
        <button
          type="button"
          aria-pressed={split}
          onClick={() => setSplit(true)}
        >
          {t("compare.split")}
        </button>
        <span
          css={{
            marginLeft: "auto",
            fontVariantNumeric: "tabular-nums",
            padding: "0 6px",
          }}
          aria-live="polite"
        >
          {jumps.length
            ? current + 1 + " / " + jumps.length
            : t("compare.none")}
        </span>
        <button
          type="button"
          title={t("compare.prev")}
          aria-label={t("compare.prev")}
          disabled={!jumps.length}
          onClick={() => move(-1)}
        >
          ↑
        </button>
        <button
          type="button"
          title={t("compare.next")}
          aria-label={t("compare.next")}
          disabled={!jumps.length}
          onClick={() => move(1)}
        >
          ↓
        </button>
        <button
          type="button"
          disabled={!jumps.length}
          aria-pressed={fold}
          onClick={() => {
            setFold(!fold);
            setExpanded([]);
          }}
        >
          {t("compare.fold")}
        </button>
      </div>
      <div
        css={{
          display: "grid",
          gridTemplateColumns: columns,
          borderBottom: border,
          textAlign: "center",
          padding: "6px 0",
          color: accent,
        }}
      >
        <strong>{left}</strong>
        <strong>{right}</strong>
      </div>
      <div
        css={{
          flex: 1,
          minHeight: 0,
          overflow: "auto",
          font: "13px/21px Consolas,monospace",
          userSelect: "text",
          tabSize: 4,
        }}
      >
        <Virtualizer
          key={itemSize ?? "auto"}
          ref={ref}
          data={{ length: rows.length }}
          itemSize={itemSize}
        >
          {(_, index) => {
            const pair = rows[index];
            if ("hidden" in pair)
              return (
                <button
                  type="button"
                  key={index}
                  css={{
                    width: "100%",
                    background: themeVars.color.neutral[200],
                    border: 0,
                    color: accent,
                    cursor: "pointer",
                    padding: 5,
                  }}
                  onClick={() => setExpanded((old) => [...old, pair.start])}
                >
                  {t("compare.expand", { count: pair.hidden })}
                </button>
              );
            return (
              <div
                key={index}
                css={{
                  display: "grid",
                  gridTemplateColumns: split ? columns : "minmax(0,1fr)",
                  whiteSpace: "pre-wrap",
                  overflowWrap: "anywhere",
                  minHeight: 21,
                  boxShadow:
                    index === jumps[current]
                      ? "inset 3px 0 " + accent
                      : undefined,
                }}
              >
                {split ? (
                  <>
                    <div
                      css={{
                        background:
                          pair.changed && pair.left ? removed : undefined,
                        borderRight: border,
                      }}
                    >
                      {cellContent(pair.left)}
                    </div>
                    <div
                      css={{
                        background:
                          pair.changed && pair.right ? added : undefined,
                      }}
                    >
                      {cellContent(pair.right)}
                    </div>
                  </>
                ) : (
                  <div
                    css={{
                      background: pair.changed
                        ? pair.left
                          ? removed
                          : added
                        : undefined,
                    }}
                  >
                    <span css={{ userSelect: "none", paddingLeft: 8 }}>
                      {pair.changed ? (pair.left ? "−" : "+") : " "}
                    </span>
                    {cellContent(pair.right ?? pair.left)}
                  </div>
                )}
              </div>
            );
          }}
        </Virtualizer>
      </div>
      <footer
        css={{
          display: "grid",
          gridTemplateColumns: columns,
          borderTop: border,
          textAlign: "center",
          fontSize: 11,
          userSelect: "text",
          overflowWrap: "anywhere",
          color: base && target && base !== target ? accent : undefined,
        }}
      >
        <span css={{ padding: 6, borderRight: border }}>
          {left} · {base ?? "…"}
        </span>
        <span css={{ padding: 6 }}>
          {right} · {target ?? "—"}
        </span>
      </footer>
    </div>
  );
}
