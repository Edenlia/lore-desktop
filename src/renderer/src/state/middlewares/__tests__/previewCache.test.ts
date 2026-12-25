// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import { expect, it } from "vitest";

import { createPreviewCache } from "../previewCache";

const preview = (bytes: number) => ({
  file: { content: new ArrayBuffer(bytes), byteLength: bytes, isBinary: false },
  fileDiffData: null,
  metadata: null,
  isLoaded: true,
  isLoading: false,
  isDiffLoading: false,
  isReloading: false,
});

it("keeps a recently viewed file and evicts the oldest cold bytes", () => {
  const trim = createPreviewCache(12);
  const bucket = { a: preview(6), b: preview(6) };
  expect(trim(bucket, "a", "a")).toEqual([]);
  trim(bucket, "b", "b");
  trim(bucket, "a", "a");
  expect(trim({ ...bucket, c: preview(5) }, "c", "c")).toEqual(["b"]);
});

it("protects pending and visible entries during a watcher reload", () => {
  const trim = createPreviewCache(8, 1);
  const bucket = {
    visible: preview(8),
    pending: { ...preview(8), isReloading: true },
    old: preview(1),
    fresh: preview(9),
  };
  expect(trim(bucket, "fresh", "visible")).toEqual(["old"]);
  expect(trim({ a: preview(0), b: preview(0) }, "b", "b")).toEqual(["a"]);
});

it("counts the partial content left by a cancelled diff", () => {
  const trim = createPreviewCache(8);
  const bucket = {
    cancelled: { ...preview(8), isLoaded: false },
    fresh: preview(8),
  };
  expect(trim(bucket, "fresh", "fresh")).toEqual(["cancelled"]);
});
