// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import { decodeWithBom } from "./decodeWithBom";

export function inspectText(buffer: ArrayBuffer, text = decodeWithBom(buffer)) {
  const bytes = new Uint8Array(buffer);
  const le = bytes[0] === 255 && bytes[1] === 254;
  const be = bytes[0] === 254 && bytes[1] === 255;
  const bom =
    le || be || (bytes[0] === 239 && bytes[1] === 187 && bytes[2] === 191);
  let encoding = le ? "UTF-16LE" : be ? "UTF-16BE" : "UTF-8";
  if (text.includes("\uFFFD")) {
    try {
      new TextDecoder(encoding, { fatal: true }).decode(buffer);
    } catch {
      encoding = "?";
    }
  }
  let lf = 0,
    crlf = 0,
    cr = 0;
  // A multi-megabyte line may have a single trailing newline. Jump to
  // separators natively instead of walking every character in JavaScript.
  const breaks = /\r\n?|\n/g;
  let match: RegExpExecArray | null;
  while ((match = breaks.exec(text))) {
    if (match[0] === "\r\n") crlf++;
    else if (match[0] === "\r") cr++;
    else lf++;
  }
  const endings = [crlf && "CRLF", lf && "LF", cr && "CR"].filter(Boolean);
  const eol =
    endings.length > 1
      ? ["CRLF " + crlf, "LF " + lf, "CR " + cr]
          .filter((v) => !v.endsWith(" 0"))
          .join(" / ")
      : endings[0] || "—";
  return {
    text,
    format: [
      encoding,
      bom ? "BOM" : "No BOM",
      eol,
      text.length && !/[\r\n]$/.test(text) ? "No final newline" : "",
    ]
      .filter(Boolean)
      .join(" · "),
  };
}
