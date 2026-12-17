// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";

import { isCancellable, usesDedicatedWorker } from "./loreWorker";

import type { InvokeArguments } from "./invoke";

const call = (loreLibCall: string, loreLibArgs: unknown = {}) =>
  ({
    commandId: "c1",
    loreLibCall,
    loreLibArgs,
    repositoryPath: "/repo",
  }) as InvokeArguments;

describe("lore worker routing", () => {
  it("runs branchDiff on its own killable worker", () => {
    expect(isCancellable(call("branchDiff"))).toBe(true);
    expect(usesDedicatedWorker(call("branchDiff"))).toBe(true);
  });

  // Its store handle lives in main's SDK instance; a worker has no such handle.
  it("[mine-scope] keeps revisionGraphBranchList in-process with its store handle", () => {
    expect(isCancellable(call("revisionGraphBranchList"))).toBe(false);
  });

  it("keeps cheap reads off the dedicated lane", () => {
    expect(usesDedicatedWorker(call("branchList"))).toBe(false);
    expect(usesDedicatedWorker(call("repositoryStatus", { count: true }))).toBe(
      false
    );
    expect(usesDedicatedWorker(call("repositoryStatus", { scan: true }))).toBe(
      true
    );
  });
});
