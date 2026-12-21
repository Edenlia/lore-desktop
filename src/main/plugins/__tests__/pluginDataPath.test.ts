// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import os from "os";
import path from "path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  assertOwnPluginDataDir,
  PLUGIN_DATA_DIR,
  resolvePluginDataPath,
} from "../pluginDataPath";

const root = path.resolve(path.sep, "userData", PLUGIN_DATA_DIR);

describe("assertOwnPluginDataDir", () => {
  let tmp: string;
  let dataRoot: string;
  let leaf: string;

  beforeEach(() => {
    // Deliberately not realpath'd: on macOS os.tmpdir() sits behind the
    // /var -> /private/var link, which the check must not mistake for escape.
    tmp = mkdtempSync(path.join(os.tmpdir(), "plugin-data-"));
    dataRoot = path.join(tmp, PLUGIN_DATA_DIR);
    leaf = resolvePluginDataPath(dataRoot, "@test/own");
    mkdirSync(dataRoot, { recursive: true });
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("accepts the plugin's own plain directory", () => {
    mkdirSync(leaf);
    expect(() => assertOwnPluginDataDir(dataRoot, leaf)).not.toThrow();
  });

  it("refuses a symlinked leaf, even one pointing inside the root", () => {
    const sibling = path.join(dataRoot, "%40test%2Fother");
    mkdirSync(sibling);
    symlinkSync(sibling, leaf, "dir");
    expect(() => assertOwnPluginDataDir(dataRoot, leaf)).toThrow(
      /not a plain directory/
    );
  });

  it("refuses a dangling symlink at the leaf", () => {
    symlinkSync(path.join(tmp, "nowhere"), leaf, "dir");
    expect(() => assertOwnPluginDataDir(dataRoot, leaf)).toThrow(
      /not a plain directory/
    );
  });

  it("refuses a regular file at the leaf", () => {
    writeFileSync(leaf, "");
    expect(() => assertOwnPluginDataDir(dataRoot, leaf)).toThrow(
      /not a plain directory/
    );
  });

  it("refuses an absent leaf: it runs after mkdir, so absence means it vanished", () => {
    expect(() => assertOwnPluginDataDir(dataRoot, leaf)).toThrow(
      /is not usable \(ENOENT/
    );
  });

  // The realpath arm, reachable without any link: on a case-insensitive
  // volume a differently cased directory satisfies mkdir and lstat, but its
  // real name is not this plugin's entry.
  const caseInsensitive = (() => {
    const probe = mkdtempSync(path.join(os.tmpdir(), "Case-"));
    try {
      return existsSync(probe.toLowerCase());
    } finally {
      rmSync(probe, { recursive: true, force: true });
    }
  })();

  it.runIf(caseInsensitive)(
    "refuses a plain directory whose real name is not the plugin's own entry",
    () => {
      mkdirSync(path.join(dataRoot, path.basename(leaf).toLowerCase()));
      expect(() => assertOwnPluginDataDir(dataRoot, leaf)).toThrow(
        /not a direct child/
      );
    }
  );
});

describe("resolvePluginDataPath", () => {
  it("encodes a scoped id into a single direct child of the root", () => {
    expect(resolvePluginDataPath(root, "@lore/branch-explorer")).toBe(
      path.join(root, "%40lore%2Fbranch-explorer")
    );
  });

  it("is injective: ids differing only in separator placement do not collide", () => {
    const a = resolvePluginDataPath(root, "@scope/a-b");
    const b = resolvePluginDataPath(root, "@scope/a/b");
    expect(a).not.toBe(b);
  });

  it("depends on the id alone, so every source lands in the same directory", () => {
    // Nothing about the plugin's own folder reaches the data path — the
    // bundled/user/dev distinction cannot change it.
    const first = resolvePluginDataPath(root, "@lore/same");
    const second = resolvePluginDataPath(root, "@lore/same");
    expect(first).toBe(second);
  });

  it("normalises a relative root before joining", () => {
    expect(resolvePluginDataPath("plugin-data", "@lore/x")).toBe(
      path.resolve("plugin-data", "%40lore%2Fx")
    );
  });

  // encodeURIComponent leaves "." untouched, so these are the only ids that
  // survive encoding as something other than a fresh directory name: they
  // resolve to the root or above it and must be refused, not clamped into it.
  it.each([
    [".", "the root itself"],
    ["..", "the root's parent"],
    ["", "an empty id"],
  ])("rejects %j — resolves to %s", (hostileId) => {
    expect(() => resolvePluginDataPath(root, hostileId)).toThrow(
      /not a direct child/
    );
  });

  it.each(["../../etc/passwd", "..\\..\\windows", "./.", "../.."])(
    "encodes traversal in %j into one direct child",
    (hostileId) => {
      const resolved = resolvePluginDataPath(root, hostileId);
      expect(path.dirname(resolved)).toBe(root);
      expect(resolved.startsWith(root + path.sep)).toBe(true);
    }
  );

  it("encodes a path separator rather than creating a nested directory", () => {
    const resolved = resolvePluginDataPath(root, "@scope/name");
    expect(path.relative(root, resolved)).not.toContain(path.sep);
  });
});
