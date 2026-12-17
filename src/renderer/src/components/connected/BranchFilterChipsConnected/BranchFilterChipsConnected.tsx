// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { Toggle, ToggleGroup } from "@epicgames/eds-react";
import { useAppDispatch, useAppSelector } from "@renderer/state/hooks";
import { effectiveBranchFilterSelector } from "@renderer/state/selectors/branchFilterSelector";
import { lastLoadedRepositoryIsLocalOnlySelector } from "@renderer/state/selectors/lastLoadedRepositorySelector";
import { setBranchFilter } from "@renderer/state/slices/globalSlice";
import { spacing } from "@renderer/theme/spacing";
import { memo, useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";

import type {
  BranchFilter,
  RemoteBranchScope,
} from "@renderer/state/slices/globalSlice";
import type { CssProps } from "@renderer/theme/styles";

type BranchFilterLocation = Exclude<keyof BranchFilter, "remoteScope">;

const REMOTE_SCOPES: ReadonlyArray<RemoteBranchScope> = ["mine", "all"];

const rowStyle: CssProps = {
  display: "flex",
  alignItems: "center",
  gap: spacing(2),
};

interface IBranchFilterChipsProps {
  locations: ReadonlyArray<BranchFilterLocation>;
}

export const BranchFilterChipsConnected = memo(
  ({ locations }: IBranchFilterChipsProps) => {
    const { t } = useTranslation();
    const dispatch = useAppDispatch();
    const pressed = useAppSelector(effectiveBranchFilterSelector);
    const isLocalOnly = useAppSelector(lastLoadedRepositoryIsLocalOnlySelector);

    const visible = useMemo(
      () =>
        locations.filter((location) => location !== "remote" || !isLocalOnly),
      [locations, isLocalOnly]
    );
    const value = useMemo(
      () => visible.filter((location) => pressed[location]),
      [visible, pressed]
    );

    const handleChange = useCallback(
      (nextValue: string[]) => {
        const toggled = visible.find(
          (location) => nextValue.includes(location) !== pressed[location]
        );
        // Ignore turning off the last pressed chip, so the filter is never all-off;
        // a disabled chip would read as off.
        if (!toggled || (value.length === 1 && pressed[toggled])) return;
        // Local always shows while Remote isn't in effect, so saving it off would hide it later.
        if (toggled === "local" && pressed.local && !pressed.remote) return;
        dispatch(setBranchFilter({ [toggled]: nextValue.includes(toggled) }));
      },
      [dispatch, pressed, value, visible]
    );

    const scopeValue = useMemo(() => [pressed.remoteScope], [pressed]);

    // The group is multi-select; the one newly pressed is the choice, and
    // unpressing the current one keeps it.
    const handleScopeChange = useCallback(
      (nextValue: string[]) => {
        const chosen = REMOTE_SCOPES.find(
          (scope) => scope !== pressed.remoteScope && nextValue.includes(scope)
        );
        if (chosen) dispatch(setBranchFilter({ remoteScope: chosen }));
      },
      [dispatch, pressed]
    );

    // A single location has nothing to choose between.
    if (visible.length < 2) return null;

    const locationChips = (
      <ToggleGroup
        aria-label={t("branches.filter.ariaLabel")}
        size="sm"
        gap={4}
        value={value}
        onChange={handleChange}
      >
        {visible.map((location) => (
          <Toggle
            key={location}
            value={location}
            label={t(`branches.${location}`)}
          />
        ))}
      </ToggleGroup>
    );

    if (!visible.includes("remote") || !pressed.remote) return locationChips;

    return (
      <div css={rowStyle}>
        {locationChips}
        <ToggleGroup
          aria-label={t("branches.filter.remoteScope.ariaLabel")}
          size="sm"
          gap={4}
          value={scopeValue}
          onChange={handleScopeChange}
        >
          {REMOTE_SCOPES.map((scope) => (
            <Toggle
              key={scope}
              value={scope}
              label={t(`branches.filter.remoteScope.${scope}`)}
            />
          ))}
        </ToggleGroup>
      </div>
    );
  }
);
