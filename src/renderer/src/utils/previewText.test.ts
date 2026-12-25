// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import { expect, it, vi } from "vitest";

import * as decoder from "./decodeWithBom";
import { previewSnapshot, previewText } from "./previewText";

it("decodes a preview once across file and diff views and uses fresh bytes after a reload", () => {
  const decode = vi.spyOn(decoder, "decodeWithBom");
  try {
    const original = new TextEncoder().encode("original\n").buffer;
    expect(previewText(original)).toBe("original\n");
    expect(previewSnapshot(original)).toMatchObject({
      text: "original\n",
      format: "UTF-8 · No BOM · LF",
    });
    expect(decode).toHaveBeenCalledOnce();
    const next = new TextEncoder().encode("updated").buffer;
    expect(previewSnapshot(next).text).toBe("updated");
    expect(decode).toHaveBeenCalledTimes(2);
  } finally {
    decode.mockRestore();
  }
});
