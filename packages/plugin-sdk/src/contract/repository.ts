// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Authored host contract for the renderer-side "repository" domain.
// Shapes transcribed from src/renderer/src/plugins/domains/repository.ts
// and its bindings — drift is caught by the domain-side satisfies check.

import type { Branch, Revision } from "../repository";

export interface RepositoryData {
  // `localOnly`: the repository has no server, so there is no remote to list.
  "repository.current": {
    path: string;
    name: string;
    localOnly: boolean;
  } | null;
  "repository.branchCount": number;
  "repository.branchNames": string[];
  // Ids of live personal branches (which `repository.branches` omits) and personal
  // tombstones (the latter once `personalBranchIdsReady`).
  "repository.personalBranchIds": string[];
  // True once personal tombstones have loaded.
  "repository.personalBranchIdsReady": boolean;
  // False while the user's Remote filter is off or the repository is local-only;
  // `repository.branches` then holds local entries only.
  "repository.remoteBranchesEnabled": boolean;
  // Scope of remote branches listed: "mine" (user's own) or "all". null while remote listing is off.
  "repository.remoteBranchScope": "mine" | "all" | null;
  // undefined until local has listed and remote has settled; one entry per location.
  // Remote entries refresh on open, sync, reload, refreshBranches, or once a minute.
  "repository.branches": Branch[] | undefined;
  "repository.branchesWithAuthors": Branch[];
  "repository.currentBranch": Branch | null;
  "repository.currentRevision": string | null;
  // Signed-in user on the active repository's server; `id` is the identity
  // Branch `creator` holds. null when unknown, signed out, or the repository
  // is local-only.
  "repository.currentUser": { id: string; name: string } | null;
  "repository.archivedBranches": Branch[];
  // Parameterized: requires { branchId } args (see RepositoryDataArgs).
  "repository.revisions": Revision[];
}

// Companion args map for parameterized data keys in this domain.
export interface RepositoryDataArgs {
  "repository.revisions": { branchId: string };
}

export interface RepositoryEvents {
  "repository.opened": { path: string; name: string };
  "repository.closed": { path: string };
  "repository.changed": { path: string };
  "file.opened": { path: string; name: string };
  "branches.updated": { location: "local" | "remote" };
  "branch.switched": { branch: string };
}

export interface RepositoryCommands {
  "repository.switch": { args: { branch: string }; result: void };
  // The host scopes this read to the Branch Explorer page: once the user
  // navigates away, other callers get slice-only data until it is shown again.
  "repository.fetchRevisions": {
    args: {
      branchIds: string[];
      // Stop at revisions created before this date (Unix ms): a lower bound,
      // so it never pages backwards. Page with `revision` instead.
      date?: number;
      // Revision hash to start the walk from; omitted → the branch tip.
      // To page back, pass the oldest revision already received; it comes
      // back as the first item of the next page.
      revision?: string;
      // Max revisions per branch per fetch; when omitted the host
      // applies its default page size (currently 25). Ignored with `date`.
      // There is no end-of-history flag: a short page can also be a failed
      // walk answered from cache, so stop when a page brings nothing older
      // than the anchor.
      length?: number;
      // true = spine-only walk stopping at the fork point (lore
      // optimization); false/omitted = include inherited ancestry.
      onlyBranch?: boolean;
    };
    item: {
      branchId: string;
      revisions: Revision[];
    };
  };
  "repository.create": {
    args: { branch: string; baseBranch?: string };
    result: void;
  };
  "repository.archive": { args: { branchName: string }; result: void };
  // Keyed by id, not name: several archived branches can share a name.
  "repository.restore": { args: { branchId: string }; result: void };
  "repository.merge": { args: { branchName: string }; result: void };
  "repository.syncToRevision": {
    args: {
      revision: string;
      revisionNumber?: number;
      title?: string;
      branchId?: string;
    };
    result: void;
  };
  "repository.refreshBranches": {
    args: Record<string, never>;
    result: void;
  };
  // Sets the user's saved Remote branch filter; the host lists remote
  // branches when it turns on.
  "repository.setRemoteBranchesEnabled": {
    args: { enabled: boolean };
    result: void;
  };
  // Sets the user's saved remote scope, shared with the host's Branches page.
  "repository.setRemoteBranchScope": {
    args: { scope: "mine" | "all" };
    result: void;
  };
  "repository.users": {
    args: { userIds: string[] };
    result: Record<string, { name: string } | null>;
  };
  // The host scopes this read to the Branch Explorer page: once the user
  // navigates away, other callers get an empty stream until it is shown again.
  "repository.revisionHistory": {
    args: {
      revision?: string;
      branch?: string;
      date?: number;
      // Omitted → unbounded full-history walk. Explicit value
      // forwarded verbatim to the host's lore revisionHistory call.
      length?: number;
      // Omitted → false (include inherited ancestry). true = spine-only
      // walk stopping at the fork point (lore optimization).
      onlyBranch?: boolean;
      // Stop the walk at the first revision (other than the anchor) the host
      // already holds; that revision is still yielded.
      stopAtKnown?: boolean;
    };
    item: Revision;
  };
}
