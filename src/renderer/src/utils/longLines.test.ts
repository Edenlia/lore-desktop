// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import { expect, it } from "vitest";

import { highlightToHastLines } from "./highlight/highlightToHastLines";
import { textBlocks, wrapPreviewRows } from "./longLines";

it("windows a multi-megabyte line without truncating or breaking a surrogate pair", () => {
  const text = "a".repeat(2047) + "😀" + "1,".repeat(3200000) + "end";
  const parts = textBlocks(text)!;
  expect(parts.join("")).toBe(text);
  expect(
    parts.every((p) => p.length <= 2048 && !/[\uD800-\uDBFF]$/.test(p))
  ).toBe(true);
});

it("preserves source numbering, text and insertion marks across visual blocks", () => {
  const text = "[" + "1,".repeat(10000) + "2]";
  const rows = highlightToHastLines("json", text + "\r\nnext").hast.map(
    (hast, i) => ({
      hast,
      kind: "line" as const,
      lineNumber: i + 1,
      isInsert: true,
    })
  );
  const blocks = wrapPreviewRows(rows);
  expect(blocks.length).toBeGreaterThan(2);
  expect(blocks[0]).toMatchObject({ lineNumber: 1 });
  expect(blocks[1]).toMatchObject({ lineNumber: 0, isInsert: true });
  expect(blocks.at(-1)).toBe(rows[1]);
  expect(
    blocks
      .slice(0, -1)
      .map((b) => (b.hast[0].type === "text" ? b.hast[0].value : ""))
      .join("")
  ).toBe(text);
  const short = [rows[1]];
  expect(wrapPreviewRows(short)).toBe(short);
});
