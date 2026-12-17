// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { sliceTester } from "@renderer/utils/sliceTester";

import reducer, {
  initialState,
  initStore,
  setLastUsedRepositoryLocation,
  setBranchFilter,
  setMigrationVersion,
  setShowOrgAndPersonalSections,
} from "./globalSlice";

describe("globalSlice", () => {
  const test = sliceTester(reducer);

  it("should set storeInitialized = true when initStore is dispatched", () => {
    test(initialState, initStore(), {
      ...initialState,
      storeInitialized: true,
    });
  });

  it("should update migrationVersion when setMigrationVersion is dispatched", () => {
    test(initialState, setMigrationVersion(3), {
      ...initialState,
      migrationVersion: 3,
    });
  });

  it("should update lastUsedRepositoryLocation when setLastUsedRepositoryLocation is dispatched", () => {
    test(initialState, setLastUsedRepositoryLocation("/Users/me/repos"), {
      ...initialState,
      lastUsedRepositoryLocation: "/Users/me/repos",
    });
  });

  it("defaults showOrgAndPersonalSections to false", () => {
    expect(initialState.showOrgAndPersonalSections).toBe(false);
  });

  it("toggles showOrgAndPersonalSections when setShowOrgAndPersonalSections is dispatched", () => {
    test(initialState, setShowOrgAndPersonalSections(true), {
      ...initialState,
      showOrgAndPersonalSections: true,
    });
  });
});

describe("branchFilter", () => {
  const test = sliceTester(reducer);

  it("setBranchFilter merges a partial update", () => {
    test(initialState, setBranchFilter({ remote: true }), {
      ...initialState,
      branchFilter: {
        local: true,
        remote: true,
        archived: false,
        remoteScope: "mine",
      },
    });
  });

  it("merges over the sanitized filter, not an all-off saved one", () => {
    test(
      {
        ...initialState,
        branchFilter: {
          local: false,
          remote: false,
          archived: false,
          remoteScope: "mine",
        },
      },
      setBranchFilter({ remote: true }),
      {
        ...initialState,
        branchFilter: {
          local: true,
          remote: true,
          archived: false,
          remoteScope: "mine",
        },
      }
    );
  });

  it("turning remote off with local off falls back to local", () => {
    test(
      {
        ...initialState,
        branchFilter: {
          local: false,
          remote: true,
          archived: false,
          remoteScope: "mine",
        },
      },
      setBranchFilter({ remote: false }),
      {
        ...initialState,
        branchFilter: {
          local: true,
          remote: false,
          archived: false,
          remoteScope: "mine",
        },
      }
    );
  });

  it("local cannot be turned off while remote and archived are off", () => {
    test(initialState, setBranchFilter({ local: false }), initialState);
  });

  it("local can be turned off once another location is on", () => {
    test(
      {
        ...initialState,
        branchFilter: {
          local: true,
          remote: true,
          archived: false,
          remoteScope: "mine",
        },
      },
      setBranchFilter({ local: false }),
      {
        ...initialState,
        branchFilter: {
          local: false,
          remote: true,
          archived: false,
          remoteScope: "mine",
        },
      }
    );
  });
});
