// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  mkdtempSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "fs";
import { open } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";

import { MAX_FORCE_LOAD_BYTES, TEXT_PREVIEW_MAX_BYTES } from "@shared/fs";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { readFileForRenderer } from "./readFileForRenderer";
import { readUassetPreview } from "./uasset/uassetPreview";

import type * as SharedFsModule from "@shared/fs";
import type * as FsPromisesModule from "fs/promises";

const preview = {
  metadata: [{ key: "AssetClass", value: "Material" }],
  thumbnail: null,
};

const { readCalls } = vi.hoisted(() => ({
  readCalls: { count: 0, maxOffsetEnd: 0 },
}));

vi.mock("fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromisesModule>();
  const wrappedOpen = vi.fn(async (...args: Parameters<typeof actual.open>) => {
    const handle = await actual.open(...args);
    const origRead = handle.read.bind(handle);
    const origReadFile = handle.readFile.bind(handle);
    handle.read = (async (...readArgs: Parameters<typeof handle.read>) => {
      readCalls.count += 1;
      const res = await origRead(...readArgs);
      const pos = typeof readArgs[3] === "number" ? readArgs[3] : 0;
      readCalls.maxOffsetEnd = Math.max(
        readCalls.maxOffsetEnd,
        pos + res.bytesRead
      );
      return res;
    }) as typeof handle.read;
    handle.readFile = (async (
      ...readFileArgs: Parameters<typeof handle.readFile>
    ) => {
      readCalls.count += 1;
      return origReadFile(...readFileArgs);
    }) as typeof handle.readFile;
    return handle;
  });
  return { ...actual, open: wrappedOpen };
});

vi.mock("@shared/fs", async (importOriginal) => ({
  ...(await importOriginal<typeof SharedFsModule>()),
  TEXT_PREVIEW_MAX_BYTES: 64 * 1024,
  MAX_FORCE_LOAD_BYTES: 128 * 1024,
}));

vi.mock("./uasset/uassetPreview", () => ({
  readUassetPreview: vi.fn(async () => preview),
  uassetPreviewGeneration: () => 0,
}));

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "rffr-"));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const write = (name: string, data: Buffer | string) => {
  const p = join(dir, name);
  writeFileSync(p, data);
  return p;
};

// Null byte in the first bytes -> isBinaryFile detects binary.
const binary = Buffer.concat([
  Buffer.from("HDR"),
  Buffer.from([0, 1, 2, 0]),
  Buffer.alloc(4096),
]);

const SCAN_CHUNK_BYTES = 64 * 1024;

const textLine = "the quick brown fox jumps over the lazy dog\n";
const textOfAtLeast = (bytes: number) =>
  textLine.repeat(Math.ceil(bytes / textLine.length));

describe("readFileForRenderer", () => {
  it.each([{}, { previewLimit: true }, { forceLoad: true }])(
    "returns only the file bytes as an opaque ArrayBuffer (%o)",
    async (options) => {
      for (const size of [0, 7, SCAN_CHUNK_BYTES, SCAN_CHUNK_BYTES + 23]) {
        const data = Buffer.alloc(size, "x");
        const result = await readFileForRenderer(
          write("bytes.json", data),
          options
        );
        expect(result.content).toBeInstanceOf(ArrayBuffer);
        if ("previewLimit" in options && size > TEXT_PREVIEW_MAX_BYTES) {
          expect(result.isTooLargeToPreview).toBe(true);
          expect(result.content.byteLength).toBe(0);
        } else {
          expect(Buffer.from(result.content).equals(data)).toBe(true);
        }
      }
    }
  );

  it("returns full content for a text file", async () => {
    const p = write("notes.txt", "hello\nworld\n");
    const r = await readFileForRenderer(p);

    expect(r.isBinary).toBe(false);
    expect(r.byteLength).toBe(12);
    expect(Buffer.from(r.content as ArrayBuffer).toString()).toBe(
      "hello\nworld\n"
    );
  });

  it("skips content for an unsupported binary, returning size only", async () => {
    const p = write("model.blend", binary);
    const r = await readFileForRenderer(p);

    expect(r.isBinary).toBe(true);
    expect(r.byteLength).toBe(binary.length);
    expect(r.size).toBe(binary.length);
    expect((r.content as ArrayBuffer).byteLength).toBe(0);
    expect(r.uassetPreview).toBeUndefined();
  });

  it("returns a parsed preview instead of content for a .uasset", async () => {
    const p = write("asset.uasset", binary);
    const r = await readFileForRenderer(p);

    expect(r.isBinary).toBe(true);
    expect(r.byteLength).toBe(binary.length);
    expect((r.content as ArrayBuffer).byteLength).toBe(0);
    expect(r.uassetPreview).toEqual(preview);
    expect(readUassetPreview).toHaveBeenCalledWith(p, 0);
  });

  it("returns a parsed preview for a conflict-suffixed .uasset~theirs", async () => {
    const p = write("asset.uasset~theirs", binary);
    const r = await readFileForRenderer(p);

    expect(r.isBinary).toBe(true);
    expect((r.content as ArrayBuffer).byteLength).toBe(0);
    expect(r.uassetPreview).toEqual(preview);
  });

  it("skips content for a conflict-suffixed unsupported binary (.blend~mine)", async () => {
    const p = write("model.blend~mine", binary);
    const r = await readFileForRenderer(p);

    expect(r.isBinary).toBe(true);
    expect((r.content as ArrayBuffer).byteLength).toBe(0);
  });

  it.each([
    [
      "clip.mp4",
      Buffer.concat([
        Buffer.from([0, 0, 0, 0x18]),
        Buffer.from("ftypmp42"),
        Buffer.from([0, 0, 0, 0]),
        Buffer.from("isommp42"),
      ]),
    ],
    [
      "spec.pdf",
      Buffer.from("%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n"),
    ],
  ])("skips content for %s, which has no preview", async (name, data) => {
    const r = await readFileForRenderer(write(name, data));

    expect(r.isBinary).toBe(true);
    expect((r.content as ArrayBuffer).byteLength).toBe(0);
  });

  it("detects a binary whose first bytes are text", async () => {
    const p = write(
      "late.blend",
      Buffer.concat([
        Buffer.from(textOfAtLeast(4096)),
        Buffer.from([0, 1, 2, 0]),
      ])
    );
    const r = await readFileForRenderer(p);

    expect(r.isBinary).toBe(true);
    expect((r.content as ArrayBuffer).byteLength).toBe(0);
  });

  it("detects a binary marker past the first scan chunk", async () => {
    const p = write(
      "huge.blend",
      Buffer.concat([
        Buffer.from(textOfAtLeast(200 * 1024)),
        Buffer.from([0, 1, 2, 0]),
      ])
    );
    const r = await readFileForRenderer(p);

    expect(r.isBinary).toBe(true);
    expect((r.content as ArrayBuffer).byteLength).toBe(0);
  });

  it("keeps a multi-chunk text file as text", async () => {
    const body = textOfAtLeast(200 * 1024);
    const p = write("big.txt", body);
    const r = await readFileForRenderer(p);

    expect(r.isBinary).toBe(false);
    expect(r.byteLength).toBe(Buffer.byteLength(body));
  });

  it("keeps NUL-padded text as text", async () => {
    const body = Buffer.concat([
      Buffer.from(textOfAtLeast(1024)),
      Buffer.alloc(16),
      Buffer.from(textOfAtLeast(1024)),
    ]);
    const p = write("padded.txt", body);
    const r = await readFileForRenderer(p);

    expect(r.isBinary).toBe(false);
    expect(r.byteLength).toBe(body.length);
  });

  it("keeps text with trailing NUL padding aligned to a scan window as text", async () => {
    const body = Buffer.concat([
      Buffer.alloc(100 * 1024, "a"),
      Buffer.alloc(512),
    ]);
    const p = write("trailing-padded.txt", body);
    const r = await readFileForRenderer(p);

    expect(r.isBinary).toBe(false);
    expect(r.byteLength).toBe(body.length);
  });

  it("treats a chunk of NUL with a single printable byte as text", async () => {
    const body = Buffer.alloc(SCAN_CHUNK_BYTES);
    body[0] = 0x61;
    const p = write("sparse.blend", body);
    const r = await readFileForRenderer(p);

    expect(r.isBinary).toBe(false);
    expect(r.byteLength).toBe(body.length);
  });

  it("treats an all-NUL file as binary", async () => {
    const p = write("zeros.blend", Buffer.alloc(1024));
    const r = await readFileForRenderer(p);

    expect(r.isBinary).toBe(true);
    expect((r.content as ArrayBuffer).byteLength).toBe(0);
  });

  it("treats an empty file as text with no content", async () => {
    const p = write("empty.txt", "");
    const r = await readFileForRenderer(p);

    expect(r.isBinary).toBe(false);
    expect(r.byteLength).toBe(0);
  });
});

describe("readFileForRenderer preview size limit", () => {
  const tooLarge = {
    content: new ArrayBuffer(0),
    byteLength: TEXT_PREVIEW_MAX_BYTES + 1,
    size: TEXT_PREVIEW_MAX_BYTES + 1,
    isBinary: true,
    isTooLargeToPreview: true,
  };

  // Sparse past the head, so only the head is written to disk.
  const writeOverLimit = (name: string, head: Buffer) => {
    const path = write(name, head);
    truncateSync(path, TEXT_PREVIEW_MAX_BYTES + 1);
    return path;
  };

  let textOverLimit: string;

  beforeAll(() => {
    textOverLimit = write(
      "over-limit.log",
      Buffer.alloc(TEXT_PREVIEW_MAX_BYTES + 1, textLine)
    );
  });
  beforeEach(() => {
    readCalls.count = 0;
    readCalls.maxOffsetEnd = 0;
    vi.mocked(open).mockClear();
  });

  describe("force-load cap", () => {
    const overCap = MAX_FORCE_LOAD_BYTES + 1;
    let overCapPath: string;

    beforeAll(() => {
      overCapPath = write("over-cap.log", Buffer.from(textLine));
      truncateSync(overCapPath, overCap);
    });

    it("refuses a forced load over the cap with a structured reason, reading nothing", async () => {
      const result = await readFileForRenderer(overCapPath, {
        forceLoad: true,
      });

      expect(readCalls.count).toBe(0);
      expect(result).toEqual({
        content: new ArrayBuffer(0),
        byteLength: overCap,
        size: overCap,
        isBinary: true,
        isTooLargeToPreview: true,
        exceedsForceLoadLimit: true,
      });
    });

    it("enforces the force-load cap via bounded descriptor reads when a file grows after fstat", async () => {
      const growingPath = write(
        "growing.log",
        Buffer.alloc(TEXT_PREVIEW_MAX_BYTES, textLine)
      );
      const actualOpen = (
        await vi.importActual<typeof FsPromisesModule>("fs/promises")
      ).open;
      vi.mocked(open).mockImplementationOnce(async (...args) => {
        const handle = await actualOpen(...args);
        const origStat = handle.stat.bind(handle);
        const origRead = handle.read.bind(handle);
        let grew = false;
        handle.stat = (async () => {
          const s = await origStat();
          if (!grew) {
            grew = true;
            writeFileSync(
              growingPath,
              Buffer.alloc(MAX_FORCE_LOAD_BYTES + 64 * 1024, textLine)
            );
          }
          return s;
        }) as typeof handle.stat;
        handle.read = (async (...readArgs: Parameters<typeof handle.read>) => {
          readCalls.count += 1;
          const res = await origRead(...readArgs);
          const pos = typeof readArgs[3] === "number" ? readArgs[3] : 0;
          readCalls.maxOffsetEnd = Math.max(
            readCalls.maxOffsetEnd,
            pos + res.bytesRead
          );
          return res;
        }) as typeof handle.read;
        return handle;
      });

      const result = await readFileForRenderer(growingPath, {
        forceLoad: true,
      });

      expect(readCalls.maxOffsetEnd).toBeLessThanOrEqual(
        MAX_FORCE_LOAD_BYTES + 1
      );
      expect(result.exceedsForceLoadLimit).toBe(true);
      expect(result.isTooLargeToPreview).toBe(true);
      expect(result.isBinary).toBe(true);
      expect((result.content as ArrayBuffer).byteLength).toBe(0);
    });

    it("still reads in full a forced load between the preview limit and the cap", async () => {
      const result = await readFileForRenderer(textOverLimit, {
        forceLoad: true,
      });

      expect(result.isTooLargeToPreview).toBeUndefined();
      expect(result.byteLength).toBe(TEXT_PREVIEW_MAX_BYTES + 1);
      expect(result.content.byteLength).toBe(TEXT_PREVIEW_MAX_BYTES + 1);
    });

    it("reads a forced load exactly at the cap", async () => {
      const atCapPath = write(
        "at-cap.log",
        Buffer.alloc(MAX_FORCE_LOAD_BYTES, textLine)
      );
      const result = await readFileForRenderer(atCapPath, {
        forceLoad: true,
      });

      expect(result.isTooLargeToPreview).toBeUndefined();
      expect(result.exceedsForceLoadLimit).toBeUndefined();
      expect(result.byteLength).toBe(MAX_FORCE_LOAD_BYTES);
    });

    it("flags a gated file over the cap so the UI can drop the Load button", async () => {
      const result = await readFileForRenderer(overCapPath, {
        previewLimit: true,
      });

      expect(result.exceedsForceLoadLimit).toBe(true);
    });

    it("does not flag a gated file under the cap", async () => {
      const result = await readFileForRenderer(textOverLimit, {
        previewLimit: true,
      });

      expect("exceedsForceLoadLimit" in result).toBe(false);
    });
  });

  it("sends a text file over the limit by size alone, without its content", async () => {
    const result = await readFileForRenderer(textOverLimit, {
      previewLimit: true,
    });

    expect(readCalls.maxOffsetEnd).toBeLessThanOrEqual(
      TEXT_PREVIEW_MAX_BYTES + 3
    );
    expect(result).toEqual(tooLarge);
  });

  it.skipIf(process.platform === "win32")(
    "applies the limit to the target of a symlink",
    async () => {
      const link = join(dir, "over-limit-link.log");
      symlinkSync(textOverLimit, link);

      const result = await readFileForRenderer(link, { previewLimit: true });

      expect(readCalls.maxOffsetEnd).toBeLessThanOrEqual(
        TEXT_PREVIEW_MAX_BYTES + 3
      );
      expect(result).toEqual(tooLarge);
    }
  );

  it("reads a text file exactly at the limit, not just under it", async () => {
    const path = write(
      "at-limit.log",
      Buffer.alloc(TEXT_PREVIEW_MAX_BYTES, textLine)
    );

    const result = await readFileForRenderer(path, { previewLimit: true });

    expect(result.isTooLargeToPreview).toBeFalsy();
    expect(result.byteLength).toBe(TEXT_PREVIEW_MAX_BYTES);
  });

  it("stops the binary scan at the limit", async () => {
    const path = write(
      "binary-past-limit.log",
      Buffer.concat([Buffer.alloc(TEXT_PREVIEW_MAX_BYTES, textLine), binary])
    );

    const result = await readFileForRenderer(path, { previewLimit: true });

    expect(result.isTooLargeToPreview).toBe(true);
  });

  it("keeps the preview of a .uasset over the limit", async () => {
    const path = writeOverLimit("over-limit.uasset", binary);

    const result = await readFileForRenderer(path, { previewLimit: true });

    expect(result.isBinary).toBe(true);
    expect(result.size).toBe(TEXT_PREVIEW_MAX_BYTES + 1);
    expect(result.uassetPreview).toEqual(preview);
    expect("isTooLargeToPreview" in result).toBe(false);
    expect((result.content as ArrayBuffer).byteLength).toBe(0);
  });

  it("reports a binary over the limit as binary, not as too large", async () => {
    const path = writeOverLimit("over-limit.blend", binary);

    const result = await readFileForRenderer(path, { previewLimit: true });

    expect(result.isBinary).toBe(true);
    expect(result.size).toBe(TEXT_PREVIEW_MAX_BYTES + 1);
    expect(result.uassetPreview).toBeUndefined();
    expect("isTooLargeToPreview" in result).toBe(false);
    expect((result.content as ArrayBuffer).byteLength).toBe(0);
  });

  it("still reads a text file under the limit", async () => {
    const path = write("small.txt", textLine);

    const result = await readFileForRenderer(path, { previewLimit: true });

    expect(result.isBinary).toBe(false);
    expect(result.byteLength).toBe(textLine.length);
    expect("isTooLargeToPreview" in result).toBe(false);
  });
});
