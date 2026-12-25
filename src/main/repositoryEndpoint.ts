// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import { randomUUID } from "node:crypto";
import { lstat, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import { repositoryEndpoint } from "@shared/repositoryEndpoint";

// The SDK has no config setter. Only accept Lore's generated top-level
// assignment and preserve every other byte (including comments and CRLF).
export async function changeEndpoint(
  root: string,
  expected: string | null,
  target: string,
  confirm: (url: string) => Promise<boolean>
) {
  const url = repositoryEndpoint(target);
  if (!url || !root || !path.isAbsolute(root))
    throw new Error("Invalid server");
  const dir = path.join(root, ".lore");
  const file = path.join(dir, "config.toml");
  const stat = await lstat(file);
  if (
    !(await lstat(dir)).isDirectory() ||
    !stat.isFile() ||
    stat.nlink !== 1 ||
    stat.size > 1024 * 1024
  )
    throw new Error("Unsupported configuration");
  const before = await readFile(file, "utf8");
  const pattern =
    /^([ \t]*remote_url[ \t]*=[ \t]*)"([^"\r\n]*)"([ \t]*(?:#[^\r\n]*)?)(?=\r?$)/gm;
  const matches = Array.from(before.matchAll(pattern));
  const current = matches[0]?.[2]?.trim();
  const local = !current || /^(lores|urcs):\/\/localhost\/?$/i.test(current);
  if (
    matches.length > 1 ||
    (matches.length && /^[ \t]*\[/m.test(before.slice(0, matches[0].index))) ||
    (!matches.length && before.includes("remote_url")) ||
    (local ? null : current) !== expected ||
    before.includes("\uFFFD")
  )
    throw new Error("Configuration changed or unsupported");
  const after = matches.length
    ? before.replace(
        pattern,
        (_, prefix: string, _old: string, comment: string) =>
          prefix + JSON.stringify(url) + comment
      )
    : "remote_url = " +
      JSON.stringify(url) +
      (before.includes("\r\n") ? "\r\n" : "\n") +
      before;
  if (!(await confirm(url))) return false;
  const temp = path.join(dir, "config-" + randomUUID() + ".tmp");
  await writeFile(temp, after, { flag: "wx", mode: stat.mode & 0o777 });
  try {
    if ((await readFile(file, "utf8")) !== before)
      throw new Error("Configuration changed");
    await rename(temp, file);
  } finally {
    await unlink(temp).catch(() => undefined);
  }
  return true;
}
