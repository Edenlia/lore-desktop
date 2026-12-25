// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import { expect, it } from "vitest";

import { inspectText } from "./textFormat";

it("distinguishes BOM, mixed endings, missing final newline and invalid input", () => {
  const info = inspectText(
    new TextEncoder().encode("\uFEFFa\r\nb\nc\rd").buffer
  );
  expect(info).toEqual({
    text: "a\r\nb\nc\rd",
    format: "UTF-8 · BOM · CRLF 1 / LF 1 / CR 1 · No final newline",
  });
  expect(
    inspectText(Uint8Array.of(0xff, 0xfe, 65, 0, 10, 0).buffer).format
  ).toBe("UTF-16LE · BOM · LF");
  expect(
    inspectText(Uint8Array.of(0xfe, 0xff, 0, 65, 0, 10).buffer).format
  ).toBe("UTF-16BE · BOM · LF");
  expect(inspectText(Uint8Array.of(0xff).buffer).format).toMatch(/^\?/);
});
