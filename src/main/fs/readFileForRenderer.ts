// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { open } from "fs/promises";
import path from "path";

import {
  MAX_FORCE_LOAD_BYTES,
  PREVIEWABLE_BINARY_EXTENSIONS,
  TEXT_PREVIEW_MAX_BYTES,
} from "@shared/fs";
import { isBinaryFileSync } from "isbinaryfile";

import { isTextWithNullBytes } from "./isTextWithNullBytes";
import {
  readUassetPreview,
  uassetPreviewGeneration,
} from "./uasset/uassetPreview";

import type { FsFile } from "@shared/fs";
import type { FileHandle } from "fs/promises";

const SCAN_CHUNK_BYTES = 64 * 1024;
// isbinaryfile only inspects the first 512 bytes of the buffer it is given
// (plus 3 as lookahead for a UTF-8 sequence on that edge), so each chunk is
// scanned in windows of that size rather than handed over whole.
const SCAN_WINDOW_BYTES = 512;
const UTF8_BOUNDARY_RESERVE = 3;
const EMPTY_CONTENT = new ArrayBuffer(0);

// Scans to the first binary window rather than probing the head: a text header
// would hide the rest, and a file that scans clean is read in full anyway, or
// is over the preview limit and scanned up to it.
async function detectIsBinary(handle: FileHandle, size: number) {
  const readLength = SCAN_CHUNK_BYTES + UTF8_BOUNDARY_RESERVE;
  const buffer = Buffer.alloc(readLength);
  let offset = 0;
  while (offset < size) {
    const { bytesRead } = await handle.read(buffer, 0, readLength, offset);
    if (bytesRead === 0) break;

    const scanEnd = Math.min(bytesRead, SCAN_CHUNK_BYTES);
    // A NUL run can fill a whole 512-byte window (trailing padding), which is
    // indistinguishable from an all-NUL file in isolation; judge it against
    // the chunk so surrounding text counts as context.
    const chunk = buffer.subarray(0, bytesRead);
    if (!isTextWithNullBytes(chunk)) {
      for (let start = 0; start < scanEnd; start += SCAN_WINDOW_BYTES) {
        const end = Math.min(
          start + SCAN_WINDOW_BYTES + UTF8_BOUNDARY_RESERVE,
          bytesRead
        );
        const window = buffer.subarray(start, end);
        if (isBinaryFileSync(window)) return true;
      }
    }

    offset += SCAN_CHUNK_BYTES;
  }

  return false;
}

async function readHandleBounded(
  handle: FileHandle,
  maxBytes: number,
  initialSize: number
): Promise<
  { content: Buffer; exceeded: false } | { exceeded: true; size: number }
> {
  const chunks: Buffer[] = [];
  let totalRead = 0;
  const readLimit = maxBytes + 1;
  let offset = 0;

  while (totalRead < readLimit) {
    const remaining = readLimit - totalRead;
    const chunkSize = Math.min(remaining, SCAN_CHUNK_BYTES);
    const chunk = Buffer.allocUnsafe(chunkSize);
    const { bytesRead } = await handle.read(chunk, 0, chunkSize, offset);
    if (bytesRead === 0) break;
    totalRead += bytesRead;
    offset += bytesRead;
    if (totalRead > maxBytes) {
      const currentStats = await handle.stat();
      return {
        exceeded: true,
        size: Math.max(currentStats.size, initialSize, totalRead),
      };
    }
    chunks.push(bytesRead === chunkSize ? chunk : chunk.subarray(0, bytesRead));
  }

  return {
    content: chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalRead),
    exceeded: false,
  };
}

// Electron clones Buffer as Uint8Array. React's development profiler then
// enumerates a prop per byte. Send an opaque ArrayBuffer, copying only when
// a slice or pooled allocation would expose bytes outside the file.
function fileBytes(bytes: Buffer): ArrayBuffer {
  const { buffer, byteOffset, byteLength } = bytes;
  if (
    buffer instanceof ArrayBuffer &&
    byteOffset === 0 &&
    buffer.byteLength === byteLength
  )
    return buffer;
  return Uint8Array.from(bytes).buffer;
}

// Binaries return size only, skipping the content read + IPC clone that froze
// the app on large files; .uasset/.umap add a preview parsed off-thread here.
export async function readFileForRenderer(
  fullPath: string,
  // Conflict backups and temp files are always read whole: resolving a
  // conflict needs the content.
  // forceLoad is the explicit "Load preview": read whole, but only up to
  // MAX_FORCE_LOAD_BYTES.
  options: { previewLimit?: boolean; forceLoad?: boolean } = {}
): Promise<FsFile> {
  const generation = uassetPreviewGeneration();
  const handle = await open(fullPath, "r");
  let isBinary = false;
  let statsSize = 0;
  try {
    const stats = await handle.stat();
    statsSize = stats.size;
    if (options.forceLoad && statsSize > MAX_FORCE_LOAD_BYTES) {
      return {
        content: EMPTY_CONTENT,
        byteLength: statsSize,
        size: statsSize,
        isBinary: true,
        isTooLargeToPreview: true,
        exceedsForceLoadLimit: true,
      };
    }
    const isOverPreviewLimit =
      !!options.previewLimit && statsSize > TEXT_PREVIEW_MAX_BYTES;
    isBinary =
      statsSize > 0
        ? await detectIsBinary(
            handle,
            isOverPreviewLimit ? TEXT_PREVIEW_MAX_BYTES : statsSize
          )
        : false;

    if (!isBinary && isOverPreviewLimit) {
      return {
        content: EMPTY_CONTENT,
        byteLength: statsSize,
        size: statsSize,
        isBinary: true,
        isTooLargeToPreview: true,
        ...(statsSize > MAX_FORCE_LOAD_BYTES && {
          exceedsForceLoadLimit: true,
        }),
      };
    }

    if (!isBinary) {
      const readLimit = options.forceLoad
        ? MAX_FORCE_LOAD_BYTES
        : options.previewLimit
          ? TEXT_PREVIEW_MAX_BYTES
          : undefined;

      if (readLimit !== undefined) {
        const readResult = await readHandleBounded(
          handle,
          readLimit,
          statsSize
        );
        if (readResult.exceeded) {
          return {
            content: EMPTY_CONTENT,
            byteLength: readResult.size,
            size: readResult.size,
            isBinary: true,
            isTooLargeToPreview: true,
            ...(readResult.size > MAX_FORCE_LOAD_BYTES && {
              exceedsForceLoadLimit: true,
            }),
          };
        }
        return {
          content: fileBytes(readResult.content),
          byteLength: readResult.content.byteLength,
          size: readResult.content.byteLength,
          isBinary: false,
        };
      }

      const content = await handle.readFile();
      return {
        content: fileBytes(content),
        byteLength: content.byteLength,
        size: statsSize,
        isBinary: false,
      };
    }
  } finally {
    await handle.close();
  }

  // Strip the ~base/~mine/~theirs conflict suffix so the real extension is read.
  const ext = path
    .extname(fullPath.replace(/~(?:base|mine|theirs)$/, ""))
    .slice(1)
    .toLowerCase();
  return {
    content: EMPTY_CONTENT,
    byteLength: statsSize,
    size: statsSize,
    isBinary: true,
    ...(PREVIEWABLE_BINARY_EXTENSIONS.has(ext) && {
      uassetPreview: await readUassetPreview(fullPath, generation),
    }),
  };
}
