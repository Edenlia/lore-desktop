// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import log from "electron-log";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  findCredentialValues,
  scrubLegacyLogCredentials,
} from "./scrubLegacyLogCredentials";
import { summarizeArgs } from "../lore/loreErrorLog";

import type * as NodeFs from "node:fs";

const fsHooks = vi.hoisted(() => ({
  beforeWrite: undefined as (() => void) | undefined,
  maxBytesPerWrite: undefined as number | undefined,
}));

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof NodeFs>();
  return {
    ...real,
    statSync: vi.fn(real.statSync),
    writeSync: ((...args: Parameters<typeof real.writeSync>) => {
      fsHooks.beforeWrite?.();
      const cap = fsHooks.maxBytesPerWrite;
      if (cap !== undefined && typeof args[3] === "number") {
        args[3] = Math.min(args[3], cap);
      }
      return (real.writeSync as (...a: unknown[]) => number)(...args);
    }) as typeof real.writeSync,
  };
});

vi.mock("electron-log", () => ({
  default: { info: vi.fn(), warn: vi.fn() },
}));

const mask = (secret: string) => "*".repeat(secret.length);

function redactCredentialValues(text: string): string {
  let masked = text;
  for (const { start, length } of findCredentialValues(text)) {
    masked =
      masked.slice(0, start) +
      "*".repeat(length) +
      masked.slice(start + length);
  }
  return masked;
}

const LEAKED_LINE =
  '[12345] [2026-05-01 10:00:00.000] [error] Lore SDK error [authLoginWithToken] commandId=abc args={"token":"lore_live_k3y","tokenType":"api-key"} | ERROR errorType=Auth invalid';

describe("findCredentialValues", () => {
  it("redacts the token an older build logged for authLoginWithToken", () => {
    expect(redactCredentialValues(LEAKED_LINE)).toBe(
      LEAKED_LINE.replace("lore_live_k3y", mask("lore_live_k3y"))
    );
  });

  it("covers the keys summarizeArgs now redacts, and skips its output", () => {
    const args = { token: "k", tokenType: "api-key", nested: { apiKey: "x" } };
    expect(redactCredentialValues(JSON.stringify(args))).toBe(
      '{"token":"*","tokenType":"api-key","nested":{"apiKey":"*"}}'
    );
    expect(findCredentialValues(summarizeArgs(args))).toEqual([]);
  });

  it("skips values already masked", () => {
    expect(findCredentialValues('{"token":"*****","password":""}')).toEqual([]);
  });

  it("stays fast on a long line of escaped quotes", () => {
    const line = `{"body":"${'<a href=\\"x\\">'.repeat(20_000)}"}`;
    const started = performance.now();
    findCredentialValues(line);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("redacts credential keys at any depth and casing", () => {
    expect(
      redactCredentialValues(
        '{"a":{"b":[{"access_token":"one"}],"Client-Secret":"two"},"password":"three"}'
      )
    ).toBe(
      '{"a":{"b":[{"access_token":"***"}],"Client-Secret":"***"},"password":"*****"}'
    );
  });

  it("consumes escaped quotes and backslashes inside the value", () => {
    expect(
      redactCredentialValues(String.raw`x {"token":"a\"b\\","path":"c"} y`)
    ).toBe(String.raw`x {"token":"******","path":"c"} y`);
  });

  it("redacts a value cut short by summarizeArgs truncation", () => {
    const line = 'args={"token":"abcâ\u0080¦(truncated) | ERROR x';
    expect(redactCredentialValues(line)).toBe(
      'args={"token":"***â\u0080¦(truncated) | ERROR x'
    );
  });

  it("leaves tokenType and other non-credential values alone", () => {
    const line = '{"tokenType":"api-key","passwordHint":"x","n":"token"}';
    expect(redactCredentialValues(line)).toBe(line);
  });

  it("leaves non-string credential values and plain prose alone", () => {
    const line = 'the "token" was {"token":null} and "secret": unquoted';
    expect(redactCredentialValues(line)).toBe(line);
  });
});

describe("scrubLegacyLogCredentials", () => {
  let dir: string;
  let mainLogPath: string;
  let oldLogPath: string;
  let markerPath: string;

  beforeEach(() => {
    vi.clearAllMocks();
    fsHooks.beforeWrite = undefined;
    fsHooks.maxBytesPerWrite = undefined;
    dir = mkdtempSync(join(tmpdir(), "log-scrub-"));
    mainLogPath = join(dir, "main.log");
    oldLogPath = join(dir, "main.old.log");
    markerPath = join(dir, "marker");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const scrub = (maxBytes?: number) =>
    scrubLegacyLogCredentials({ mainLogPath, markerPath, maxBytes });

  it("masks both the live and the rotated log in place, leaving no other file", () => {
    writeFileSync(mainLogPath, `${LEAKED_LINE}\n`);
    writeFileSync(oldLogPath, `${LEAKED_LINE}\r\n`);

    scrub();

    const expected = LEAKED_LINE.replace(
      "lore_live_k3y",
      mask("lore_live_k3y")
    );
    expect(readFileSync(mainLogPath, "utf8")).toBe(`${expected}\n`);
    expect(readFileSync(oldLogPath, "utf8")).toBe(`${expected}\r\n`);
    expect(readdirSync(dir).sort()).toEqual([
      "main.log",
      "main.old.log",
      "marker",
    ]);
  });

  it("keeps every other byte, including invalid UTF-8, unchanged", () => {
    const before = Buffer.concat([
      Buffer.from("héllo ✓ … "),
      Buffer.from([0xff, 0xfe, 0x80]),
      Buffer.from(` ${LEAKED_LINE}\n[info] tail`),
    ]);
    writeFileSync(mainLogPath, before);

    scrub();

    expect(readFileSync(mainLogPath)).toEqual(
      Buffer.from(
        before
          .toString("latin1")
          .replace("lore_live_k3y", mask("lore_live_k3y")),
        "latin1"
      )
    );
  });

  it("does not rewrite a file that is clean or already redacted", () => {
    const clean = `${LEAKED_LINE.replace("lore_live_k3y", mask("lore_live_k3y"))}\n`;
    writeFileSync(mainLogPath, clean);
    const mtime = new Date("2020-01-01T00:00:00Z");
    utimesSync(mainLogPath, mtime, mtime);

    scrub();

    expect(readFileSync(mainLogPath, "utf8")).toBe(clean);
    expect(statSync(mainLogPath).mtimeMs).toBe(mtime.getTime());
    expect(log.info).not.toHaveBeenCalled();
    expect(existsSync(markerPath)).toBe(true);
  });

  it("keeps a line another instance appends while it scrubs", () => {
    writeFileSync(mainLogPath, `${LEAKED_LINE}\n`);
    fsHooks.beforeWrite = () => {
      fsHooks.beforeWrite = undefined;
      appendFileSync(mainLogPath, "[info] appended meanwhile\n");
    };

    scrub();

    expect(readFileSync(mainLogPath, "utf8")).toBe(
      `${LEAKED_LINE.replace("lore_live_k3y", mask("lore_live_k3y"))}\n[info] appended meanwhile\n`
    );
    expect(existsSync(markerPath)).toBe(true);
  });

  it("finishes a mask the OS writes in several short pieces", () => {
    writeFileSync(mainLogPath, `${LEAKED_LINE}\n`);
    fsHooks.maxBytesPerWrite = 3;

    scrub();

    expect(readFileSync(mainLogPath, "utf8")).toBe(
      `${LEAKED_LINE.replace("lore_live_k3y", mask("lore_live_k3y"))}\n`
    );
    expect(existsSync(markerPath)).toBe(true);
  });

  it("leaves the marker unset when a write makes no progress", () => {
    writeFileSync(mainLogPath, `${LEAKED_LINE}\n`);
    fsHooks.maxBytesPerWrite = 0;

    scrub();

    expect(log.warn).toHaveBeenCalledWith(
      `Credential scrub of ${mainLogPath} failed:`,
      expect.objectContaining({
        message: expect.stringContaining("short write"),
      })
    );
    expect(existsSync(markerPath)).toBe(false);
  });

  it("runs once: the marker makes later runs a no-op", () => {
    writeFileSync(mainLogPath, LEAKED_LINE);
    scrub();
    expect(existsSync(markerPath)).toBe(true);

    writeFileSync(mainLogPath, LEAKED_LINE);
    scrub();

    expect(readFileSync(mainLogPath, "utf8")).toBe(LEAKED_LINE);
  });

  it("completes when there are no log files yet", () => {
    scrub();
    expect(existsSync(markerPath)).toBe(true);
  });

  it("skips a file over the size cap and logs it", () => {
    writeFileSync(mainLogPath, LEAKED_LINE);

    scrub(10);

    expect(readFileSync(mainLogPath, "utf8")).toBe(LEAKED_LINE);
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining(`Skipped credential scrub of ${mainLogPath}`)
    );
    expect(existsSync(markerPath)).toBe(true);
  });

  it("logs a file it cannot read and retries on the next startup", () => {
    // A real non-directory parent can report ENOENT on Windows.
    const error = Object.assign(new Error("ENOTDIR"), { code: "ENOTDIR" });
    vi.mocked(statSync).mockImplementationOnce(() => {
      throw error;
    });
    expect(() => scrub()).not.toThrow();
    expect(log.warn).toHaveBeenCalledWith(
      `Credential scrub of ${mainLogPath} failed:`,
      error
    );
    expect(existsSync(markerPath)).toBe(false);
    scrub();
    expect(existsSync(markerPath)).toBe(true);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "leaves the file intact when it cannot be written",
    () => {
      writeFileSync(mainLogPath, LEAKED_LINE);
      chmodSync(mainLogPath, 0o400);
      try {
        expect(() => scrub()).not.toThrow();
      } finally {
        chmodSync(mainLogPath, 0o600);
      }

      expect(readFileSync(mainLogPath, "utf8")).toBe(LEAKED_LINE);
      expect(readdirSync(dir)).toEqual(["main.log"]);
      expect(log.warn).toHaveBeenCalledWith(
        `Credential scrub of ${mainLogPath} failed:`,
        expect.objectContaining({ code: "EACCES" })
      );
      expect(existsSync(markerPath)).toBe(false);
    }
  );

  it("does not throw when the marker cannot be written", () => {
    writeFileSync(mainLogPath, LEAKED_LINE);

    expect(() =>
      scrubLegacyLogCredentials({
        mainLogPath,
        markerPath: join(dir, "missing", "marker"),
      })
    ).not.toThrow();
    expect(readFileSync(mainLogPath, "utf8")).not.toContain("lore_live_k3y");
    expect(log.warn).toHaveBeenCalledWith(
      "Credential scrub of app logs failed:",
      expect.anything()
    );
  });
});
