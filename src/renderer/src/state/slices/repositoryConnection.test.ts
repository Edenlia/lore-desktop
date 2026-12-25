// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";

import { repositoryConnectionReducer as reduce } from "./repositoryConnection";
import { loreCheckRepositoryServer as probe } from "../actions/loreCheckRepositoryServer";
import { loreLoadRepository } from "../actions/loreLoadRepository";
import { repositoryRouteExited } from "../actions/repositoryRouteExited";

import type { SliceRepository } from "./repositoriesSlice";

const path = "/repo";
const load = (url: string, online = true, localStatus = false) =>
  loreLoadRepository.fulfilled(
    {
      repositoryPath: path,
      serverUrl: url,
      statusRevision: {
        remoteAvailable: online,
        remoteAuthorized: online,
        remoteUnauthenticated: false,
      },
    } as SliceRepository,
    "load",
    { path, localStatus }
  );

describe("connection indicator", () => {
  it("keeps server evidence across local reads, then updates on a real server check", () => {
    const start = reduce(undefined, load("lores://nas"));
    expect(start.result).toBe("connected");
    expect(reduce(start, load("lores://nas", false, true))).toBe(start);
    const pending = reduce(start, probe.pending("request", { path }));
    expect(pending.request).toBe("request");
    const offline = reduce(
      pending,
      probe.fulfilled({ path, outcome: "unreachable" }, "request", { path })
    );
    expect(offline.result).toBe("problem");
    expect(offline.request).toBeUndefined();
    expect(reduce(offline, load("lores://nas")).result).toBe("connected");
  });
  it("drops stale replies after migration or route exit", () => {
    const pending = reduce(
      reduce(undefined, load("lores://old")),
      probe.pending("request", { path })
    );
    const migrated = reduce(pending, load("lores://new", false));
    const late = probe.fulfilled({ path, outcome: "reachable" }, "request", {
      path,
    });
    expect(reduce(migrated, late).result).toBe("problem");
    expect(reduce(reduce(pending, repositoryRouteExited()), late)).toEqual({});
  });
  it("does not mark a busy local workspace offline", () => {
    const pending = reduce(
      reduce(undefined, load("lores://nas")),
      probe.pending("request", { path })
    );
    expect(
      reduce(
        pending,
        probe.fulfilled({ path, outcome: "refused" }, "request", { path })
      ).result
    ).toBe("connected");
  });
});
