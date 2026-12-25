// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import { describe, expect, it } from "vitest";

import { getServerLabel } from "../RepositoryRowContent";

import type { RemoteServer } from "@shared/remoteServer";

const servers: RemoteServer[] = [
  { name: "Prod", url: "https://prod.example.com" } as RemoteServer,
];

describe("getServerLabel", () => {
  it("distinguishes servers sharing a host", () => {
    expect(
      getServerLabel("lores://nas:41337", [
        { name: "Other", url: "lores://nas:41338" },
      ])
    ).toBe("nas:41337");
  });
  it("returns the matching server name by hostname", () => {
    expect(getServerLabel("https://prod.example.com/org/repo", servers)).toBe(
      "Prod"
    );
  });

  it("returns the address for a remote repo with no matching server", () => {
    expect(getServerLabel("https://unknown.example.com", servers)).toBe(
      "unknown.example.com"
    );
  });
  it("returns 'Unknown' when there is no server url (legacy local repo)", () => {
    expect(getServerLabel(null, servers)).toBe("Unknown");
  });
  it("returns 'Local only' for a local-only repo, regardless of server url", () => {
    expect(getServerLabel(null, servers, true)).toBe("Local only");
    expect(getServerLabel("https://prod.example.com", servers, true)).toBe(
      "Local only"
    );
  });
});
