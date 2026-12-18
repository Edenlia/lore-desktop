// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

// Guards a class of bug the adapter unit tests cannot catch: the mock bridge
// used in those tests does not enforce plugin access grants, but the real host
// gates data reads under "data:*" grants, repository commands under
// "call:repository.*" grants. If the manifest omits required grants, the plugin
// throws AccessDenied at runtime.
const manifestPath = resolve(
  process.cwd(),
  "packages/plugins/@lore/branch-explorer/package.json"
);
const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
  plugin?: { access?: string[] };
};

describe("@lore/branch-explorer manifest access grants", () => {
  const access = manifest.plugin?.access ?? [];

  // data.get / data.on (replay-1 subscriptions) are gated under data:* grants.
  it("declares data grants for data plane reads", () => {
    const dataGrants = access.filter((g) => g.startsWith("data:"));
    expect(dataGrants.length).toBeGreaterThan(0);
  });

  // Read-flavored commands (repository.users, repository.fetchRevisions,
  // repository.refreshBranches) are gated under call:repository.* grants.
  it("declares call grants for repository commands", () => {
    const callGrants = access.filter((g) => g.startsWith("call:repository."));
    expect(callGrants.length).toBeGreaterThan(0);
  });

  // Verify specific critical grants are present.
  it("declares required data and call grants", () => {
    // Without this grant the visualizer never receives a language and hides
    // all translated text.
    expect(access).toContain("data:app.language");
    // Without this the visualizer never learns who "me" is, so another user's
    // personal branch would open menus.
    expect(access).toContain("data:repository.currentUser");
    expect(access).toContain("data:repository.branches");
    // Without this the graph never leaves its pending list request.
    expect(access).toContain("data:repository.remoteBranchesEnabled");
    // Without this a Mine/All switch reports branches as archived.
    expect(access).toContain("data:repository.remoteBranchScope");
    // Without these the toolbar cannot offer the Remote and scope toggles.
    expect(access).toContain("data:repository.current");
    expect(access).toContain("call:repository.setRemoteBranchesEnabled");
    expect(access).toContain("call:repository.setRemoteBranchScope");
    expect(access).toContain("call:repository.switch");
    expect(access).toContain("call:repository.create");
  });
});
