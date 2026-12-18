# Changelog

All notable changes to `@lore-vcs/branch-visualizer`. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the package uses semantic versioning. Changes wait under `Unreleased` until a release CR gives them a version, and each entry sits under the version it was published in. **Breaking** marks a change that forces the host to change its own code: a removed or renamed export, prop, action or command, or a changed callback payload or event shape. Dependency and styling changes are not breaking.

## [Unreleased]

### Changed

- The `@lore-vcs/sdk` peer dependency also accepts 0.16.x, so hosts can move to SDK 0.16.0.

### Fixed

- Loading a repository with thousands of remote branches no longer freezes the graph. The layout worker keeps the revisions and the full layout, receives only what changed between builds, builds only the newest request when several arrive during a build, and sends back the drawn geometry as compact transferred arrays without revision data. Old layouts are no longer kept in memory after newer ones replace them. The drawn graph is unchanged, and hosts that install their own worker with `setGraphLayoutWorkerFactory` need no change.
- Panning the graph on a repository with thousands of branches no longer stutters. The visible area is recalculated once per 200 pixels of movement instead of on every mouse move, each of which walked the whole graph.
- With `revisionBatchSize` set, the first walk of each branch other than the current one waits for the current branch's first batch and stops at its oldest revision, as without the prop. Each branch used to load a full batch at startup, which on repositories with thousands of branches ran the graph out of memory.
- With `reuseLanes`, a branch whose start is not loaded yet no longer shares a lane after an earlier branch. Its lane is kept free from the left edge, and a line continues left from its oldest loaded revision to show that its history goes on. Hovering the line shows the branch name.
- With `reuseLanes`, a merge no longer reserves the target branch's lane back to the merged revision, so branches share lanes more often, and a merge source that loads late no longer moves the branches that share the target's lane.
- With `reuseLanes`, a branch whose first commit comes long after its fork no longer keeps its parent's lane reserved out to that commit, so a later branch can follow the parent on its lane.
- With `reuseLanes`, a personal branch is always on the lane right below the branch it tracks, as it is without `reuseLanes`. Other branches still share that lane before and after it.

## [2.4.0] - 2026-12-14

### Added

- Clicking a branch's lane views the branch and double-clicking it switches to it, the same as its label. The cursor is a pointer over a lane that can be clicked.
- Hovering a branch's lane, its label or one of its revision nodes brightens the whole branch: its lines, its label and all its revision nodes. The node under the pointer keeps its white outline, and nothing brightens while a mouse button is held. Branches of another user's personal work do not brighten and their lanes have no pointer cursor or menu. The hover area around the lane line is 14px wide on screen at any zoom, capped at the distance between lanes, and the lane tooltip and right-click menu use the same area.
- `IBranchLabelNode` has an optional `branchCreated`, the branch's creation time in epoch milliseconds.
- The graph handles the editor's `selectedRevision` platform event, sent in reply to `init`, and restores the selected revision or branch after a reload. `PlatformEventTag.SELECTED_REVISION` is added for it.

### Changed

- Focusing a revision, from the Focus button or the editor, now returns the zoom to the default level while it pans, and also when the revision is already in view at another zoom. Viewing a branch keeps the current zoom.
- The `@lore-vcs/sdk` peer dependency accepts 0.14.x or 0.15.x, so hosts can move to SDK 0.15.0. The dead handling of the `ERROR` event, which SDK 0.15.0 removed and earlier versions never sent, is gone; behaviour is unchanged.
- The date strip above the graph is 32px tall instead of 44px, with a 1px bottom border and no top border, so it lines up with a 32px panel header beside it.
- A `branchPushed` platform event reads branch info and history only for a branch the graph shows: one with revisions loaded, a local copy, the current, viewed or selected branch, or the current user's own branch. For any other branch it moves the cached remote tip and sends no command. An archived branch is still restored as before.
- The editor's branch-archived platform event is named `branchArchived`, and `PlatformEventTag.BRANCH_ARCHIVED` is added for it. The old `branchDeleted` tag is still accepted for one release.

### Fixed

- Revision-history telemetry now logs parallelism peaks on power-of-two milestones instead of every increment, avoiding log floods when thousands of branches load at once.

- Fixed the graph stalling during large streaming loads by coalescing layout rebuilds on an adaptive interval while still applying repository switches, filter changes, and shrinks immediately.
- Fixed the graph freezing for more than a minute while a repository with thousands of branches loads. The branch list now lands in batches instead of one store update per branch, branches that finish loading together are marked loaded in one update, and a branch waiting for the current branch no longer checks every other waiting branch.
- Fixed history walks that should run to their end stopping after 100 revisions. Lore returns at most 100 revisions when no positive length is given, so a branch with more than 100 revisions lost the merge edge from its second parent, and a branch was loaded only 200 revisions deep inside the date window. These walks now send the explicit length 2147483647; walks capped on purpose keep their length.
- Fixed a floating branch label drawn over a revision that shows both the merge and the branch icon. A gap too narrow to hold a label next to such a revision now shows none.
- Fixed panning left taking tens of seconds, and thousands of history commands, to bring in older history. Each loading round used to ask every branch that was not fully loaded, and it searched for older revisions with a step taken from the newest commits, restarting from that step after every find. A round now asks only the branches that can have revisions in its window, which it knows from each branch's newest unloaded revision, and the step adjusts to bring about 100 revisions per round. At startup a branch is asked for its tip revision first and gets a history walk only when that tip is newer than the current branch's oldest loaded revision. A partly loaded branch whose round found nothing new is asked once for the date of its next older revision, and is left alone until the window reaches that date.
- Fixed the labels of empty branches running past the end of the date strip. A branch created on the strip's newest day now sits inside that day's panel; a branch created on any other day stays outside, as before.

## [2.3.1] - 2026-12-02

### Fixed

- Fixed the graph still panning to a branch's head when a zoom button was clicked right after a click on the branch's label.

## [2.3.0] - 2026-12-02

### Added

- The synced branch shows its check on every label along the branch, not only the first one. A label too short to hold the icon next to at least an ellipsis shows no icon.
- The branch being viewed shows an eye icon on each of its labels, and its revisions show their authors' colours and initials, like the synced branch. A branch that is both viewed and synced shows only the check.
- The branch-label and edge menu contexts have `isViewedBranch` and `viewBranch()`, so a host menu can offer to view a branch: `viewBranch()` does what a left-click on the label does, and `isViewedBranch` tells whether the branch is already viewed.

### Changed

- A branch label now brightens slightly more on hover and fades in and out, and the branch pulse is now two brighter beats with a soft white glow over 1.4 s. The pulse is off when the system asks for reduced motion.
- A label click and `viewBranch()` now pan to the branch's head when it is out of view; a label click waits for the double-click window first.

## [2.2.1] - 2026-12-01

### Changed

- A focus on an empty branch whose current revision is still on its parent (a `focusRevision` event or the zoom-controls Focus button) now pans to the branch's own label, selects its lane and pulses it. It no longer selects the revision on the parent branch, and the Focus button calls `onRevisionSelected(null)`, so the host clears its selected revision.

## [2.2.0] - 2026-11-30

### Added

- Added branch-only focus: a `focusRevision` event with an empty `revisionId` pans to the branch's head, only when the head is out of view and keeping the zoom, and pulses the branch once it is there.
- A `focusRevision` event with a loaded revision now selects that revision and its lane, without calling `onRevisionSelected`.
- A `focusRevision` event for a hidden archived branch now draws that branch for as long as it is the viewed branch, and loads its history. It is hidden again when another branch becomes the viewed one (another focus, or a click on a node or on a label once the double-click window has passed). The archive icon shows it as revealed and hides it on the first click; a background click and the zoom-controls Focus button do not change the viewed branch. Hiding it by a click on another branch keeps the clicked node where it is on screen. The temporary reveal is never reported through `archivedBranchesVisibilityChanged` and is not restored after a restart.
- A left-click on a branch label that selects its lane now also pulses the branch once, without panning; a double-click that switches branch stops the pulse.

### Changed

- With a Lore that lists only local branches, a `focusRevision` event for an archived branch no longer reveals it permanently; it is revealed temporarily like any other hidden archived branch.
- A `focusRevision` event that arrives before the current branch has loaded is held and applied once the graph loads, taking the place of the initial fit to the current tip, instead of being ignored.
- A focus pans only when its target is out of view. A revision that is not loaded is focused as a branch-only focus of its branch, a revision that sits on an ancestor of the named branch (an empty branch whose current revision is still on its parent) is focused on that ancestor, and a revision on any other branch is ignored with a warning.
- A focus for a branch that has no lane waits up to 5 s from the moment the graph is loaded, then is dropped with a warning; a branch hidden by the personal-branch filter is dropped at once. A newer focus replaces the older one, and a click, a background click or a pan or zoom gesture drops a waiting focus.
- The Focus button in the zoom controls selects the current revision and reports it through `onRevisionSelected`, like a click on its node; a temporarily revealed archived branch is hidden unless it is the current branch.

### Fixed

- Fixed a focus held for an unloaded revision being applied after the user had clicked elsewhere or moved the view.
- Fixed the focus pulse running on after a click on a node, a branch label or the background.
- Fixed the graph failing to render once it holds more than about 125,000 nodes; working out its bounds no longer passes every node as a function argument.

## [2.1.1] - 2026-11-26

### Fixed

- Fixed the graph staying on the loading overlay with a Lore that lists only local branches by default. The visualizer now requests the local and the remote branch list as two explicit commands, so a host that answers `lore_branch_list` itself must honour `Local` and `Remote`.

## [2.1.0] - 2026-11-26

### Added

- Added a `nodeMenuTrigger` prop. With `"hover"`, resting the cursor on a revision node for 0.5 s opens the node menu centred above the node and leaving the node closes it, so the host can render a read-only preview; a click then only selects the revision. The default `"click"` keeps the menu opening on a left click.

## [2.0.1] - 2026-11-25

### Fixed

- Fixed the zoom tooltips, the branch loading and updating progress text, the archived-branch name prefix and the time-axis "Week of" label rendering in English in every locale; all 12 locales now carry the localization team's translations. The new empty-state message keeps its English text in the other locales until its own translation request comes back.

## [2.0.0] - 2026-11-24

### Changed

- **Breaking:** Renamed the package from `@ucs/branch-visualizer` to `@lore-vcs/branch-visualizer`; hosts change the dependency name and every import specifier.
- Changed the `@lore-vcs/sdk` peer dependency to 0.14.0, so the event parser and enums match the editor.
- Revealing or hiding an archived branch from its archive icon keeps the icon's branch point in place, and later rebuilds, including the one that adds the revealed branch's revisions, keep it there until another icon is clicked.
- Graph whites, the date-axis divider black and the pill divider hover colour now come from EDS theme tokens through `themeVars`; colours without an exact EDS token stay literal.

### Added

- Added the `remoteBranchesEnabled` prop. `false` lists local branches only and resolves each branch's remote state with one `lore_branch_info` lookup, so remotely archived branches still show their archive icon and pushed branches their remote copy, while a merge from a branch that is not present locally is drawn as a merge node without its incoming edge. A local archive alone never produces an icon: a branch archived locally but still active on the remote draws its remote copy, and a create or push notification for a branch whose branch info still says archived leaves it archived; `"pending"` holds the list request until the host knows the editor's setting, and the first boolean value is kept for the life of the component. Absent or `true` keeps today's two-list behaviour unchanged.
- The debug dump now records the editor and Lore events the visualizer received, the Redux actions it dispatched, the Lore commands still in flight and the console warnings, when the debug dump is enabled. Until now those sections were always empty because the recorder was never wired into the store.
- Added an empty-state message to the graph: a repository with no revisions, including one that reports no branches yet, now shows "No revisions yet. Check-in your changes and create your first revision." instead of a blank canvas.
- Added an optional `onBranchLabelClick(branchId)` prop, with its `BranchLabelClickHandler` type. A host that passes it gets a primary click on any branch label, revealed archived ones included: the click selects that branch's lane without panning, so a double-click still reaches `onSwitchBranchRequest`, and then calls the handler. Labels show a pointer cursor while the prop is set. Without the prop a label click does nothing, as before.
- Added the `onRevisionSelected` prop with the `SelectedRevision` and `RevisionSelectedHandler` types. A left-click on a revision node reports its branch and revision, a left-click on a branch label selects the branch's lane and reports the branch with a `null` revision, and a background click that clears either selection reports `null`. Nodes and labels are clickable whenever the prop is set, with or without `onMenuTrigger`. Clicks on other users' personal branches report nothing, and a personal branch reports nothing until the current user is known.

### Fixed

- Fixed the permanent label and tooltip of a revealed archived branch showing the raw name; they now show the `archived_` prefix like every other mention of the branch.
- Fixed the debug dump reporting every branch as missing its label and a viewport stuck at position 0,0 and scale 1. The dump now lists the labels present in the DOM and the pan, zoom and size of the graph viewport.
- Fixed a `focusRevision` arriving within 150 ms of the previous one being dropped, which left the previous branch selected in the graph; the newest request in a burst now lands once the window closes, and each visualizer store keeps its own window.
- Fixed a focus request still in flight moving the focus back after a newer focus or a label click had replaced it, whether it was waiting for its revision to load, queued at the end of the 150 ms window, or set in the frame before the graph rendered it.
- Fixed the root branch's label disappearing when its branch info was refreshed after a commit or push. Lore reports a parentless branch's parent as a zero-hash id, which the store had turned into a bogus fork point. Branch info now stores the `stack` Lore sends instead of rebuilding a one-entry stack from `parent` and `branchPoint`, so a refresh also keeps a branch's full ancestry.

## [1.9.0] - 2026-11-09

### Changed

- Reverted the revision popover to the behaviour from before 1.7.0: a left-click on a node selects it and opens the host's menu at the cursor, and hovering opens nothing. The hover preview is parked until a host panel takes the node actions over.

## [1.8.0] - 2026-11-06

### Added

- Added `isTrackedBranch` to the node menu context's `branchDetails`, so a host can offer Sync to Revision on the branch a personal branch tracks as well as on the current branch. Optional for consumers built before 1.8.0; absent means false.

### Changed

- Changed the `@lore-vcs/sdk` peer dependency to 0.13.0, so the event parser and enums match the editor.

## [1.7.5] - 2026-11-05

### Added

- Added this changelog, shipped inside the package.

## [1.7.4] - 2026-11-05

No user-facing changes. The workspace moved to TypeScript 5.9 and the lockfile was deduplicated.

## [1.7.3] - 2026-11-04

### Added

- Added a permanent branch label before the root branch's first revision, with the same menu, hover and double-click behaviour as other labels.

### Fixed

- Fixed the branch-load progress pill covering the zoom and focus buttons.
- Fixed double-clicking the label of a revealed archived branch, which now switches to it.

## [1.7.2] - 2026-11-04

### Fixed

- Fixed the startup freeze and panning lag on large repositories by bounding every history walk to the current branch's cutoff date or a length cap. Hidden archived merge parents now load one dated step per progressive round instead of a full walk.

## [1.7.1] - 2026-11-04

### Added

- Animated focus pans over 320 ms, keeping the zoom level and cancelling when the user scrolls or drags. Added a `pulseBranch` action that lights a branch up once, and made hovering a branch label brighten it.

## [1.7.0] - 2026-11-03

### Changed

- Changed the revision popover to a read-only preview that opens after hovering a node for half a second and closes when the cursor leaves. Left-click now only selects the node. The menu callback contract is unchanged.

### Removed

- Removed Sync to Revision, Restore as Latest and Load Backup from the revision popover; the editor offers them in its own panel.

## [1.6.0] - 2026-11-02

### Added

- Added a pill with both icons at full size for revisions that are both a branch point and a merge. Clickable nodes show a hover ring, and left-click sets a graph-local selected state.
- Added the Branch List's checkmark to the synced branch's origin label.

### Changed

- Changed the archive icon to a rounded square on a solid connector that whitens on hover.

## [1.5.1] - 2026-10-29

### Fixed

- Fixed loading of remote-only revisions of a branch whose local copy is behind, and of holes below a moved tip.

## [1.5.0] - 2026-10-28

### Changed

- Changed the `@lore-vcs/sdk` peer dependency to 0.12.0.

Releases before 1.5.0 predate this file.
