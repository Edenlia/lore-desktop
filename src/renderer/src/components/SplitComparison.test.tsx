// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import { expect, it } from "vitest";

import {
  alignLines,
  comparisonRows,
  windowComparison,
} from "./SplitComparison";

it("aligns replacements, retains unmatched rows and numbers both versions independently", () => {
  const rows = alignLines([
    " first",
    "-old",
    "-removed",
    "+new",
    " last",
    "+added",
  ]);
  expect(rows.map(({ left, right }) => [left?.line, right?.line])).toEqual([
    ["first", "first"],
    ["old", "new"],
    ["removed", undefined],
    ["last", "last"],
    [undefined, "added"],
  ]);
  expect(rows[3]).toMatchObject({
    changed: false,
    left: { number: 4 },
    right: { number: 3 },
  });
});

it("retains three context lines and targets both hunks when folded or inline", () => {
  const aligned = alignLines([
    "-one",
    "+two",
    ...Array<string>(18).fill(" context"),
    "-three",
    "+four",
  ]);
  const folded = comparisonRows(aligned, true, true, []);
  expect(folded.jumps).toEqual([0, 8]);
  expect(folded.rows[4]).toEqual({ hidden: 12, start: 1 });
  expect(comparisonRows(aligned, false, true, [1]).jumps).toEqual([0, 20]);
  const inline = comparisonRows(aligned, false, true, []);
  expect(inline.jumps).toEqual([0, 9]);
  expect(inline.rows[0]).toMatchObject({ left: { line: "one" } });
  expect(inline.rows[1]).toMatchObject({ right: { line: "two" } });
});
it("tracks line numbers when only patch hunks are available", () => {
  const rows = alignLines(["@@ -45,2 +88,2 @@", "-old", "+new", " tail"]);
  expect(rows[1]).toMatchObject({
    left: { number: 45 },
    right: { number: 88 },
  });
});

it.each([true, false])(
  "windows asymmetric long replacements after alignment (split %s)",
  (split) => {
    const long = "a".repeat(20000);
    const pairs = alignLines(["-short", "+" + long, " context", "+last"]);
    const { rows, jumps } = windowComparison(
      comparisonRows(pairs, split, false, [])
    );
    expect(jumps).toEqual([0, rows.length - 1]);
    expect(rows[jumps[1]]).toMatchObject({
      right: { line: "last", number: 3 },
    });
    expect(
      rows.filter((row) => "left" in row && row.left?.line === "short")
    ).toHaveLength(1);
    expect(
      rows
        .slice(0, -2)
        .map((row) => ("right" in row ? row.right?.line : ""))
        .join("")
    ).toBe(long);
  }
);
