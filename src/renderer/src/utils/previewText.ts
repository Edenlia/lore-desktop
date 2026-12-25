// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import { decodeWithBom } from "./decodeWithBom";
import { inspectText } from "./textFormat";

// Preview buffers are immutable. A reload creates a new buffer, and evicting
// a file releases both the decoded text and the lazily computed format.
type Preview = { text: string; format?: string };
const previews = new WeakMap<ArrayBuffer, Preview>();

function previewEntry(buffer: ArrayBuffer) {
  let preview = previews.get(buffer);
  if (!preview) {
    preview = { text: decodeWithBom(buffer) };
    previews.set(buffer, preview);
  }
  return preview;
}

export const previewText = (buffer: ArrayBuffer) => previewEntry(buffer).text;

export function previewSnapshot(buffer: ArrayBuffer) {
  const entry = previewEntry(buffer);
  entry.format ??= inspectText(buffer, entry.text).format;
  return { text: entry.text, format: entry.format };
}
