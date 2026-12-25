// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  bundledWorkerPackagesPlugin,
  filesFromMetafile,
  filesFromRollupBundle,
  packageRootOf,
  packagesForFiles,
  readManifests,
  writeManifest,
} from "../bundledPackages.mjs";

describe("packageRootOf", () => {
  it("returns the package directory for unscoped and scoped packages", () => {
    expect(packageRootOf("/r/node_modules/react/index.js")).toBe(
      "/r/node_modules/react"
    );
    expect(packageRootOf("/r/node_modules/@emotion/react/dist/x.js")).toBe(
      "/r/node_modules/@emotion/react"
    );
  });

  it("uses the innermost node_modules of a pnpm layout", () => {
    expect(
      packageRootOf(
        "/r/node_modules/.pnpm/d3-zoom@3.0.0/node_modules/d3-zoom/src/zoom.js"
      )
    ).toBe("/r/node_modules/.pnpm/d3-zoom@3.0.0/node_modules/d3-zoom");
  });

  it("handles Windows separators", () => {
    expect(packageRootOf("C:\\r\\node_modules\\uuid\\dist\\v4.js")).toBe(
      "C:/r/node_modules/uuid"
    );
  });

  it("returns null outside node_modules or for an incomplete scope", () => {
    expect(packageRootOf("/r/src/renderer/main.tsx")).toBeNull();
    expect(packageRootOf("/r/node_modules/@scope")).toBeNull();
  });
});

describe("bundle inputs", () => {
  it("keeps rendered and stylesheet modules from a Rollup bundle", () => {
    const files = filesFromRollupBundle({
      "index.js": {
        type: "chunk",
        modules: {
          "/r/node_modules/a/index.js": { renderedLength: 10 },
          "/r/node_modules/b/index.js": { renderedLength: 0 },
          "/r/node_modules/c/style.css": { renderedLength: 0 },
          "\0/r/node_modules/d/cjs.js?commonjs-proxy": { renderedLength: 5 },
          "\0vite/preload-helper.js": { renderedLength: 50 },
          "/r/src/app.tsx": { renderedLength: 99 },
        },
      },
      "style.css": { type: "asset" },
    });
    expect(files).toEqual([
      "/r/node_modules/a/index.js",
      "/r/node_modules/c/style.css",
      "/r/node_modules/d/cjs.js",
    ]);
  });

  it("keeps esbuild inputs that contributed bytes, resolved from cwd", () => {
    const files = filesFromMetafile(
      {
        outputs: {
          "dist/renderer.js": {
            inputs: {
              "node_modules/d3/src/index.js": { bytesInOutput: 120 },
              "node_modules/unused/index.js": { bytesInOutput: 0 },
              "eds-icon-barrel:node_modules/x/y.js": { bytesInOutput: 4 },
              "src/renderer.tsx": { bytesInOutput: 300 },
            },
          },
        },
      },
      "/r"
    );
    expect(files).toEqual([
      path.resolve("/r/node_modules/d3/src/index.js").split(path.sep).join("/"),
    ]);
  });
});

describe("packages and manifests", () => {
  let repo: string;

  const install = (rel: string, pkg: object): string => {
    const dir = path.join(repo, rel);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "package.json"), JSON.stringify(pkg));
    return dir;
  };

  beforeEach(() => {
    repo = mkdtempSync(path.join(os.tmpdir(), "bundled-packages-"));
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  it("resolves files to installed packages, deduped and sorted", () => {
    const zod = install("node_modules/zod", { name: "zod", version: "3.0.0" });
    const alias = install("node_modules/my-alias", {
      name: "real-pkg",
      version: "1.2.3",
    });
    const pkgs = packagesForFiles(
      [
        path.join(zod, "lib/a.js"),
        path.join(zod, "lib/b.js"),
        path.join(alias, "index.js"),
      ],
      repo
    );
    expect(pkgs).toEqual([
      { name: "real-pkg", version: "1.2.3", path: "node_modules/my-alias" },
      { name: "zod", version: "3.0.0", path: "node_modules/zod" },
    ]);
  });

  it("throws when a bundled package has no package.json", () => {
    expect(() =>
      packagesForFiles([path.join(repo, "node_modules/ghost/index.js")], repo)
    ).toThrow(/no package.json/);
  });

  it("round-trips manifests, including nested plugin sources", () => {
    const a = { name: "a", version: "1.0.0", path: "node_modules/a" };
    const b = { name: "b", version: "2.0.0", path: "node_modules/b" };
    writeManifest(repo, "renderer", [a, b]);
    writeManifest(repo, "plugins/@lore/branch-explorer", [b]);
    const { sources, packages } = readManifests(repo);
    expect(sources.sort()).toEqual([
      "plugins/@lore/branch-explorer",
      "renderer",
    ]);
    expect(packages).toHaveLength(2);
  });

  it("writes one manifest per worker entry", () => {
    const pkg = install("node_modules/w", { name: "w", version: "1.0.0" });
    const plugin = bundledWorkerPackagesPlugin("renderer", repo);
    const generateBundle = plugin.generateBundle as (
      options: unknown,
      bundle: unknown
    ) => void;
    generateBundle.call(
      {},
      {},
      {
        "editor.worker.js": {
          type: "chunk",
          isEntry: true,
          name: "editor.worker",
          modules: { [path.join(pkg, "index.js")]: { renderedLength: 1 } },
        },
      }
    );
    expect(readManifests(repo).sources).toEqual([
      "renderer-workers/editor.worker",
    ]);
  });

  it("reads nothing when no build has run", () => {
    expect(readManifests(repo)).toEqual({ sources: [], packages: [] });
  });
});
