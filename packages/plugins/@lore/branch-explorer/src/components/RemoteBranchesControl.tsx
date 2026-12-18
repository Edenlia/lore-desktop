// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { Toggle, ToggleGroup } from "@epicgames/eds-react";
import {
  memo,
  useCallback,
  useMemo,
  type CSSProperties,
  type JSX,
} from "react";

import { useBranchExplorerTranslation } from "../i18n";

export type RemoteBranchScope = "mine" | "all";

const REMOTE_SCOPES: readonly RemoteBranchScope[] = ["mine", "all"];

const containerStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  flexWrap: "wrap",
  gap: 8,
};

export interface RemoteBranchesControlProps {
  readonly remoteEnabled: boolean;
  readonly onSetRemoteEnabled: (enabled: boolean) => void;
  // null hides the scope chips (the host reports no scope while Remote is off).
  readonly remoteScope: RemoteBranchScope | null;
  readonly onSetRemoteScope: (scope: RemoteBranchScope) => void;
}

export const RemoteBranchesControl = memo(function RemoteBranchesControl({
  remoteEnabled,
  onSetRemoteEnabled,
  remoteScope,
  onSetRemoteScope,
}: RemoteBranchesControlProps): JSX.Element {
  const { t } = useBranchExplorerTranslation();
  const scopeValue = useMemo(
    () => (remoteScope ? [remoteScope] : []),
    [remoteScope]
  );

  // The group is multi-select; the one newly pressed is the choice, and
  // unpressing the current one keeps it.
  const handleScopeChange = useCallback(
    (nextValue: string[]) => {
      const chosen = REMOTE_SCOPES.find(
        (scope) => scope !== remoteScope && nextValue.includes(scope)
      );
      if (chosen) onSetRemoteScope(chosen);
    },
    [onSetRemoteScope, remoteScope]
  );

  return (
    <div style={containerStyle}>
      <Toggle
        size="sm"
        label={t("sidebar.remoteBranches")}
        selected={remoteEnabled}
        onChange={onSetRemoteEnabled}
      />
      {remoteEnabled && remoteScope ? (
        <ToggleGroup
          aria-label={t("page.remoteScope.ariaLabel")}
          size="sm"
          gap={4}
          value={scopeValue}
          onChange={handleScopeChange}
        >
          {REMOTE_SCOPES.map((scope) => (
            <Toggle
              key={scope}
              value={scope}
              label={t(`page.remoteScope.${scope}`)}
            />
          ))}
        </ToggleGroup>
      ) : null}
    </div>
  );
});
