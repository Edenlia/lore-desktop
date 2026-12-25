// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import path from "node:path";

import { describe, expect, it } from "vitest";

import { pluginBundleRefreshExcludes } from "../pluginBundleRefreshExclude";

const root = "/work/lore-desktop";
const devRoots = ["/Users/me/demo", "/work/plugins"];

function excludedBy(roots: string[]): (filePath: string) => boolean {
  const excludes = pluginBundleRefreshExcludes(roots);
  return (filePath: string) => {
    const id = path.resolve(filePath).split(path.sep).join("/");
    return excludes.some((re) => re.test(id));
  };
}

describe("pluginBundleRefreshExcludes", () => {
  const excluded = excludedBy(devRoots);

  it("excludes an in-tree workspace plugin bundle", () => {
    expect(
      excluded(
        `${root}/packages/plugins/@lore/branch-explorer/dist/renderer.js`
      )
    ).toBe(true);
  });

  it("excludes a user-installed plugin bundle", () => {
    expect(
      excluded(
        "/Users/me/Library/Application Support/lore-desktop/plugins/@acme/hello/dist/renderer.js"
      )
    ).toBe(true);
  });

  it("excludes a linked bundle under a configured root", () => {
    expect(excluded("/Users/me/demo/@acme/hello/dist/renderer.js")).toBe(true);
    expect(excluded("/work/plugins/x/dist/r.js")).toBe(true);
  });

  // The behaviour b4 replaces: bundles outside the project root used to be
  // excluded wholesale, which is why the allow-list could be the home dir.
  // Now only the configured roots are covered.
  it("does not exclude a linked bundle outside the configured roots", () => {
    expect(excluded("/Users/me/other/@acme/hello/dist/renderer.js")).toBe(
      false
    );
  });

  it("excludes a bundle directly under a configured root", () => {
    expect(excluded("/Users/me/demo/dist/renderer.js")).toBe(true);
  });

  it("excludes an in-root bundle written with Windows separators", () => {
    const bundle =
      path.resolve(devRoots[0]) + "\\@acme\\hello\\dist\\renderer.js";
    expect(
      pluginBundleRefreshExcludes(devRoots).some((re) => re.test(bundle))
    ).toBe(true);
  });

  // The renderer entry's split chunks sit a level deeper, in dist/chunks/, and
  // are loaded by relative import from the entry — so Fast Refresh must skip
  // them for the same reason it skips the entry.
  it("excludes split chunks under each kind of plugin dist/", () => {
    expect(
      excluded(
        `${root}/packages/plugins/@lore/branch-explorer/dist/chunks/page-ABCD1234.js`
      )
    ).toBe(true);
    expect(
      excluded(
        "/Users/me/Library/Application Support/lore-desktop/plugins/@acme/hello/dist/chunks/page-ABCD1234.js"
      )
    ).toBe(true);
    expect(
      excluded("/Users/me/demo/@acme/hello/dist/chunks/page-ABCD1234.js")
    ).toBe(true);
  });

  it("does not exclude host renderer source", () => {
    expect(excluded(`${root}/src/renderer/src/App.tsx`)).toBe(false);
  });

  // In-tree behaviour must not change: a dist/ segment inside the project
  // root is host source as far as Fast Refresh is concerned.
  it("does not exclude a dist/ segment inside the project root", () => {
    expect(excluded(`${root}/src/renderer/src/components/dist/Thing.tsx`)).toBe(
      false
    );
  });

  it("does not exclude workspace plugin source", () => {
    expect(
      excluded(
        `${root}/packages/plugins/@lore/branch-explorer/src/renderer.tsx`
      )
    ).toBe(false);
  });

  it("does not exclude a configured root's source", () => {
    expect(excluded("/Users/me/demo/@acme/hello/src/renderer.tsx")).toBe(false);
  });

  it("does not exclude a path where dist is only a name prefix", () => {
    expect(excluded("/Users/me/demo/distribution/app.tsx")).toBe(false);
  });

  it("treats a root with a trailing separator the same as one without", () => {
    const withSlash = excludedBy(devRoots.map((r) => `${r}/`));
    const paths = [
      `${root}/src/renderer/src/App.tsx`,
      `${root}/src/renderer/src/components/dist/Thing.tsx`,
      `${root}/packages/plugins/@lore/branch-explorer/dist/renderer.js`,
      "/Users/me/demo/@acme/hello/dist/renderer.js",
      "/Users/me/other/@acme/hello/dist/renderer.js",
      "/work/plugins/x/dist/r.js",
      "/Users/me/demo/distribution/app.tsx",
    ];
    for (const p of paths) {
      expect(withSlash(p)).toBe(excluded(p));
    }
  });

  // A root that normalises to the separator itself has no room for the
  // separator the other roots' patterns demand after the prefix.
  it("excludes bundles under a filesystem-root dev root", () => {
    const excludedFromRoot = excludedBy(["/"]);
    expect(excludedFromRoot("/anything/dist/x.js")).toBe(true);
    expect(excludedFromRoot("/dist/x.js")).toBe(true);
    expect(excludedFromRoot("/anything/src/x.ts")).toBe(false);
  });

  it("still requires a separator after a non-root dev root", () => {
    const excludedFromWork = excludedBy(["/work"]);
    expect(excludedFromWork("/work/dist/x.js")).toBe(true);
    expect(excludedFromWork("/work/a/b/dist/x.js")).toBe(true);
    expect(excludedFromWork("/workspace/dist/x.js")).toBe(false);
  });

  it("escapes regex metacharacters in a configured root", () => {
    const metaRoot = "/Users/me/demo (2)";
    const excludedMeta = excludedBy([metaRoot]);
    expect(excludedMeta(`${metaRoot}/@acme/hello/dist/renderer.js`)).toBe(true);
    expect(excludedMeta("/Users/me/demo 2/@acme/hello/dist/renderer.js")).toBe(
      false
    );
    expect(excludedMeta(`${metaRoot}/@acme/hello/src/renderer.tsx`)).toBe(
      false
    );
  });

  it("emits only the two in-tree patterns when no roots are configured", () => {
    expect(pluginBundleRefreshExcludes([])).toEqual([
      /[\\/]packages[\\/]plugins[\\/][^\\/]+[\\/][^\\/]+[\\/]dist[\\/]/,
      /[\\/]lore-desktop[\\/]plugins[\\/][^\\/]+[\\/][^\\/]+[\\/]dist[\\/]/,
    ]);
  });

  it("emits one pattern per configured root", () => {
    expect(pluginBundleRefreshExcludes(devRoots)).toHaveLength(
      2 + devRoots.length
    );
  });
});
