// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import { themeVars } from "@epicgames/eds-react";
import { lineToRoot } from "@renderer/utils/highlight/highlightToHastLines";
import { toJsxRuntime } from "hast-util-to-jsx-runtime";
import { Fragment, useMemo } from "react";
import { jsx, jsxs } from "react/jsx-runtime";
import { Virtualizer } from "virtua";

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
        {cell.number}
      </span>
      {typeof cell.line === "string"
        ? cell.line
        : toJsxRuntime(lineToRoot(cell.line.hast), { Fragment, jsx, jsxs })}
    </>
  );
}
export function SplitComparison({
  lines,
  left,
  right,
}: {
  lines: Line[];
  left: string;
  right: string;
}) {
  const pairs = useMemo(() => alignLines(lines), [lines]);
  const border = "1px solid " + themeVars.color.border.subtle;
  return (
    <div
      css={{
        height: "100%",
        display: "flex",
        flexDirection: "column",
        minHeight: 0,
      }}
    >
      <div
        css={{
          display: "grid",
          gridTemplateColumns: "1fr 1fr",
          fontSize: 12,
          borderBottom: border,
          textAlign: "center",
          padding: "8px 0",
          color: themeVars.color.foreground.accent,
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
        <Virtualizer data={pairs} itemSize={21}>
          {(pair, index) => (
            <div
              key={index}
              css={{
                display: "grid",
                gridTemplateColumns: "repeat(2,minmax(0,1fr))",
                whiteSpace: "pre-wrap",
                overflowWrap: "anywhere",
                minHeight: 21,
              }}
            >
              <div
                css={{
                  background:
                    pair.changed && pair.left
                      ? "rgba(238,65,75,.18)"
                      : undefined,
                  borderRight: border,
                }}
              >
                {cellContent(pair.left)}
              </div>
              <div
                css={{
                  background:
                    pair.changed && pair.right
                      ? "rgba(35,181,95,.18)"
                      : undefined,
                }}
              >
                {cellContent(pair.right)}
              </div>
            </div>
          )}
        </Virtualizer>
      </div>
    </div>
  );
}
