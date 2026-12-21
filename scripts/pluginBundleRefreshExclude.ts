// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import path from "node:path";

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeRoot(root: string): string {
  const resolved = path.resolve(root);
  // resolve() already drops a trailing separator for native paths; the strip
  // also covers a foreign-style root (a Windows path given to posix resolve).
  return resolved.replace(/[\\/]+$/, "") || resolved;
}

// Pre-built plugin bundles must skip React Fast Refresh: they are already
// compiled by esbuild, and the refresh preamble hoists a top-level
// `inWebWorker` that collides with the same name inlined from a dependency
// (ulid). Three places such bundles come from in dev: workspace plugins,
// user-installed plugins, and dev folders linked from the Plugins screen —
// the last of which live under whichever roots LORE_PLUGIN_DEV_ROOTS names,
// so each configured root contributes a pattern for the dist/ segments
// under it. Paths nowhere near those roots are host source and keep Fast
// Refresh.
export function pluginBundleRefreshExcludes(devRoots: string[]): RegExp[] {
  const perRoot = devRoots.map((root) => {
    const normalized = normalizeRoot(root);
    // Vite uses forward slashes for module IDs even when resolve() returns backslashes.
    const escaped =
      path.sep === "\\"
        ? normalized.split(path.sep).map(escapeRegExp).join("[\\\\/]")
        : escapeRegExp(normalized);
    // A filesystem root is all separator, so demanding another matches nothing.
    const prefix = /[\\/]$/.test(normalized) ? escaped : `${escaped}[\\\\/]`;
    return new RegExp(`^${prefix}(?:[\\s\\S]*[\\\\/])?dist[\\\\/]`);
  });

  return [
    /[\\/]packages[\\/]plugins[\\/][^\\/]+[\\/][^\\/]+[\\/]dist[\\/]/,
    /[\\/]lore-desktop[\\/]plugins[\\/][^\\/]+[\\/][^\\/]+[\\/]dist[\\/]/,
    ...perRoot,
  ];
}
