// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import type { RowItem } from "@renderer/state/selectors/lastLoadedRepositoryFileTreeSelectedFileSelector";

// One minified animation can be several MB on one physical line. Even a
// virtual list would otherwise lay out that entire line on every resize.
export const LONG_LINE_LIMIT = 8192;
const BLOCK_SIZE = 2048;

// Mount a few blocks for the first paint, not a screenful of short rows.
// virtua measures the actual heights after layout. Mixed files keep its
// automatic estimation. Approximate a 13px monospace font at 21px line height.
export function blockHeightHint(
  sourceRows: number,
  displayRows: number,
  split = false
) {
  if (displayRows < sourceRows * 2) return undefined;
  const columns = split ? 60 : 125;
  return Math.ceil(BLOCK_SIZE / columns) * 21;
}

export function textBlocks(text: string): string[] | undefined {
  if (text.length <= LONG_LINE_LIMIT) return;
  const blocks: string[] = [];
  for (let start = 0; start < text.length; ) {
    let end = start + BLOCK_SIZE;
    const last = text.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff && end < text.length) end--;
    blocks.push(text.slice(start, end));
    start = end;
  }
  return blocks;
}

export function rowBlocks(row: RowItem): string[] | undefined {
  const first = row.hast[0];
  if (row.hast.length === 1 && first.type === "text")
    return textBlocks(first.value);
  return undefined;
}

export function wrapPreviewRows(rows: RowItem[]): RowItem[] {
  let result: RowItem[] | undefined;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const blocks = rowBlocks(row);
    if (!blocks) {
      result?.push(row);
      continue;
    }
    result ??= rows.slice(0, i);
    for (const [index, value] of blocks.entries()) {
      result.push({
        ...row,
        ...(index && row.kind === "line" ? { lineNumber: 0 } : {}),
        hast: [{ type: "text", value }],
      });
    }
  }
  return result ?? rows;
}
