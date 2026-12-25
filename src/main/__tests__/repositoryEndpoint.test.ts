// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { repositoryEndpoint } from "@shared/repositoryEndpoint";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { changeEndpoint } from "../repositoryEndpoint";

const target = "lores://nas:41337";
const before =
  'remote_url = "lores://old" # server\r\nidentity = "me"\r\n[store]\r\nmax_size = 42\r\n';
let root: string, file: string;
describe("repository server migration", () => {
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "lore-endpoint-"));
    await mkdir(path.join(root, ".lore"));
    file = path.join(root, ".lore", "config.toml");
    await writeFile(file, before);
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });
  it("changes only the endpoint", async () => {
    expect(
      await changeEndpoint(root, "lores://old", target, async () => true)
    ).toBe(true);
    expect(await readFile(file, "utf8")).toBe(
      before.replace("lores://old", target)
    );
  });
  it("leaves a cancelled edit alone", async () => {
    expect(
      await changeEndpoint(root, "lores://old", target, async () => false)
    ).toBe(false);
    expect(await readFile(file, "utf8")).toBe(before);
  });
  it("refuses a stale editor", async () => {
    await expect(
      changeEndpoint(root, "lores://other", target, async () => true)
    ).rejects.toThrow();
    expect(await readFile(file, "utf8")).toBe(before);
  });
  it("protects a concurrent external edit", async () => {
    await expect(
      changeEndpoint(root, "lores://old", target, async () => {
        await writeFile(file, "external");
        return true;
      })
    ).rejects.toThrow();
    expect(await readFile(file, "utf8")).toBe("external");
  });
  it("connects an offline clone", async () => {
    await writeFile(file, "[store]\n");
    await changeEndpoint(root, null, target, async () => true);
    expect(await readFile(file, "utf8")).toBe(
      'remote_url = "lores://nas:41337"\n[store]\n'
    );
  });
  it.each([
    "file:///etc",
    "lores://user:pw@nas",
    "lores://nas/path",
    "grpc://nas:77898",
    'lore://host"\nother = "x',
    "lores://localhost",
  ])("rejects %s", (value) => expect(repositoryEndpoint(value)).toBeNull());
});
