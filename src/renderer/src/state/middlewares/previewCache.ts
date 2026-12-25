// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import type { IInitialStateType } from "../slices/filesTreeSlice";

type Bucket = IInitialStateType["files"][string];

const sizeOf = (entry: Bucket[string]) =>
  entry.file.content.byteLength +
  (entry.file.uassetPreview?.thumbnail?.data.byteLength ?? 0) +
  (entry.fileDiffData?.patch?.length ?? 0) * 2;

// Bound source buffers and patch strings separately from derived highlights.
// Never discard the visible file or a pending request, even above budget.
export function createPreviewCache(limit = 64 * 1024 * 1024, count = 64) {
  const opened = new WeakMap<object, number>();
  let sequence = 0;
  return (bucket: Bucket, path: string, selected: string): string[] => {
    if (!bucket[path]) return [];
    opened.set(bucket[path], ++sequence);
    const candidates: string[] = [];
    let bytes = 0;
    let entries = 0;
    for (const [key, entry] of Object.entries(bucket)) {
      if (entry.isLoading || entry.isReloading || entry.isDiffLoading) continue;
      entries++;
      bytes += sizeOf(entry);
      if (key !== selected && key !== path) candidates.push(key);
    }
    if (bytes <= limit && entries <= count) return [];
    candidates.sort(
      (a, b) => (opened.get(bucket[a]) ?? 0) - (opened.get(bucket[b]) ?? 0)
    );
    let end = 0;
    while (end < candidates.length && (bytes > limit || entries > count)) {
      const entry = bucket[candidates[end++]];
      bytes -= sizeOf(entry);
      entries--;
    }
    return candidates.slice(0, end);
  };
}
