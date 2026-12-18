# @lore/branch-explorer

First-party Branch Explorer plugin, and the default view of the host's **Branches**
tab. Renders the `branch-visualizer` package as a native in-process React
component — imported as an ordinary workspace dependency with no prebuilt bundle.

## Architecture

Two layers, and the split matters:

- **`src/adapter/`** — `HostIpcProvider` implements the visualizer's `IIpcProvider`
  seam and translates its commands into `bridge.repository` / `bridge.lore` calls.
  This is where the host-model adaptation lives: command short-circuits, revision
  batching, the by-hash index, platform-event synthesis, the tip-confirm poll, and
  the hidden-view defer/replay that fixes ref 20920.
- **`src/pages/branchExplorerPage.tsx`** — the shell: toolbar (Reload, New Branch),
  branch sidebar with archived-parent grouping and a Remote toggle (hidden for
  repositories with no server), revision-details popover, and the visualizer pane.

Mutations split by owner. Create, switch, and merge call `bridge.repository`
directly from the shell. Archive (`uefnArchiveBranch`) and sync-to-revision
(`uefnRevisionSync`) originate inside the visualizer's own menus and are routed by
the adapter's command router — the shell does not wire them. The host owns every
confirmation dialog and surfaces every error; the shell renders no local alerts.

Reads never cross IPC: `bridge.repository` reads host Redux directly behind a
capability gate.

## Visibility and keep-alive

- Page activation comes from the host via `usePageActivation()`
  (`@lore-vcs/desktop-plugins-sdk/react`) and is pushed to `provider.setVisible` — the fix in
  ref 20920 depends on it. The host derives activation from the route, so it is settled
  before the commit that hides the page; nothing observes the `display: none`
  toggle. Read it in an effect: the hook is subscription-shaped so observing it
  costs no re-render, and re-rendering a keep-alive page redraws the whole graph.
- The same signal drives `setGraphVisibility` into the visualizer store:
  **while inactive the graph stands down** — no progressive-load retries, no
  missing-parent fetches — and resumes on activation when the view needs data.
- **Leaving the page cancels its revision walks.** The host's cohort batcher tags
  them with the `branchExplorer` read surface, whose read scope closes on
  nav-away: in-flight walks are cancelled, and walks arriving afterwards are
  refused at registration rather than chased by a delayed second sweep.
- **Read gates:** with the scope closed, `repository.revisions` answers from the
  host's Redux slice instead of walking and `repository.revisionHistory` yields
  nothing. Scopes start open, so a read before the first navigation is admitted.
- **Cancellation is a process kill.** Graph walks run on the shared
  `revisionHistory` worker. Closing the scope cancels each walk, and that worker
  is killed once nothing on it is still wanted, since the SDK's `asyncIter`
  stops delivering events but still awaits the native call. The worker respawns
  lazily on return.
- **Tip-confirm replay:** a `branchCommitted` confirmation cannot succeed while
  hidden (the gates answer from a stale slice), so exhausted confirmations park
  in `branchSetSync` and replay on show — otherwise a commit made while hidden
  would be recorded as known but never announced.
- Repository-change reset derives from `onDidChangeBranches` rather than a
  `repository:opened` event. The plugin deliberately does not declare
  `events.subscribe`: the event-derived `repoPath` could latch `null` under
  keep-alive.

## Access grants

The plugin declares verb-prefixed grants in `package.json` (`plugin.access`):

- `data:repository.current`
- `data:repository.branches`
- `data:repository.personalBranchIds`
- `data:repository.personalBranchIdsReady`
- `data:repository.remoteBranchesEnabled`
- `data:repository.archivedBranches`
- `data:repository.currentBranch`
- `data:repository.currentRevision`
- `data:repository.currentUser`
- `data:repository.revisions`
- `call:repository.create`
- `call:repository.users`
- `call:repository.refreshBranches`
- `call:repository.setRemoteBranchesEnabled`
- `call:repository.setRemoteBranchScope`
- `call:repository.switch`
- `call:repository.archive`
- `call:repository.merge`
- `call:repository.syncToRevision`
- `call:repository.fetchRevisions`
- `call:repository.revisionHistory`

Archived-tombstone reads (`archivedBranches()`) require `data:repository.archivedBranches`;
all mutations require the corresponding `call:repository.*` grants.

## Development

```bash
pnpm dev -- /path/to/repository   # plugin is auto-discovered
pnpm --filter @lore/branch-explorer exec vitest run
node scripts/build-plugins.mjs --root packages/plugins
```

Every tier is esbuild-bundled by `lore-plugin build`'s `buildOnce`. This
package's `tsconfig.json` extends `packages/plugins/tsconfig.base.json`, a
check-only config covering all of `src/` except tests; add plugin-specific
options there. Both `pnpm build:plugins` and `pnpm typecheck` (its
`typecheck:plugins` step) check against it.

Run the keep-alive verification procedure manually: navigate away from the
Branches tab and back, confirming zero new lore calls are issued on revisit.
