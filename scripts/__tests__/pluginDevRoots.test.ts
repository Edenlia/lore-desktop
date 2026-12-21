// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import path from "node:path";

import { describe, expect, it } from "vitest";

import { parsePluginDevRoots, pluginDevServing } from "../pluginDevRoots";

describe("parsePluginDevRoots", () => {
  it("returns no roots when the variable is unset", () => {
    expect(parsePluginDevRoots(undefined)).toEqual([]);
  });

  it("returns no roots for an empty value", () => {
    expect(parsePluginDevRoots("")).toEqual([]);
  });

  it("splits on the given delimiter", () => {
    expect(parsePluginDevRoots("/a:/b", ":")).toEqual([
      path.resolve("/a"),
      path.resolve("/b"),
    ]);
  });

  it("uses path.delimiter by default", () => {
    expect(parsePluginDevRoots(["/a", "/b"].join(path.delimiter))).toHaveLength(
      2
    );
  });

  it("drops empty and whitespace-only entries", () => {
    expect(parsePluginDevRoots("/a::  :/b", ":")).toEqual([
      path.resolve("/a"),
      path.resolve("/b"),
    ]);
  });

  it("trims surrounding whitespace off each entry", () => {
    expect(parsePluginDevRoots(" /a : /b ", ":")).toEqual([
      path.resolve("/a"),
      path.resolve("/b"),
    ]);
  });

  it("collapses duplicates and preserves first-seen order", () => {
    expect(parsePluginDevRoots("/b:/a:/b:/a/", ":")).toEqual([
      path.resolve("/b"),
      path.resolve("/a"),
    ]);
  });

  it("resolves relative entries against the cwd", () => {
    expect(parsePluginDevRoots("plugins:../sibling", ":")).toEqual([
      path.resolve("plugins"),
      path.resolve("../sibling"),
    ]);
  });

  it("splits a Windows-style list on the semicolon delimiter", () => {
    expect(parsePluginDevRoots("C:\\dev\\plugins;D:\\other", ";")).toEqual([
      path.resolve("C:\\dev\\plugins"),
      path.resolve("D:\\other"),
    ]);
  });
});

// What electron.vite.config.ts consumes: a root reachable through /@fs/ but
// missing from the Fast Refresh exclusion gets the refresh preamble injected
// into its pre-built bundle and the import throws, so both lists must come
// from one parse of the variable.
describe("pluginDevServing", () => {
  const projectRoot = "/work/lore-desktop";
  const userPluginsRoot =
    "/Users/me/Library/Application Support/lore-desktop/plugins";
  const base = { projectRoot, userPluginsRoot };

  it("feeds the same parsed roots to the allow-list and the refresh exclusion", () => {
    const serving = pluginDevServing(
      ["/Users/me/demo", "/work/plugins"].join(path.delimiter),
      base
    );

    expect(serving.fsAllow).toEqual([
      projectRoot,
      userPluginsRoot,
      path.resolve("/Users/me/demo"),
      path.resolve("/work/plugins"),
    ]);

    // Two in-tree patterns plus one per configured root, in that order.
    expect(serving.refreshExclude).toHaveLength(4);
    const [, , demo, plugins] = serving.refreshExclude;
    expect(demo.test(path.resolve("/Users/me/demo/x/dist/a.js"))).toBe(true);
    expect(plugins.test(path.resolve("/work/plugins/dist/a.js"))).toBe(true);
  });

  it("allows only the base roots and excludes only in-tree bundles when unset", () => {
    const serving = pluginDevServing(undefined, base);

    expect(serving.fsAllow).toEqual([projectRoot, userPluginsRoot]);
    expect(serving.refreshExclude).toEqual([
      /[\\/]packages[\\/]plugins[\\/][^\\/]+[\\/][^\\/]+[\\/]dist[\\/]/,
      /[\\/]lore-desktop[\\/]plugins[\\/][^\\/]+[\\/][^\\/]+[\\/]dist[\\/]/,
    ]);
  });
});
