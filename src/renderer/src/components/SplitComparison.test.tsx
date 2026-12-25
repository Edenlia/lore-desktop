// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import { expect, it } from "vitest";

import { alignLines } from "./SplitComparison";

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
