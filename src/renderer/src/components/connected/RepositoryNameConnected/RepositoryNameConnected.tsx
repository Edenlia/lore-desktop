// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { Text } from "@epicgames/eds-react";
import { useAppSelector } from "@renderer/state/hooks";
import { repositoryNameSelector } from "@renderer/state/selectors/lastLoadedRepositorySelector";
import { spacing } from "@renderer/theme/spacing";

import type { CssProps } from "@renderer/theme/styles";

const containerStyle: CssProps = {
  minWidth: 0,
  padding: spacing(2, 3, 2, 2),
};

const textStyle: CssProps = {
  lineHeight: 1,
};

export const RepositoryNameConnected = () => {
  const repositoryName = useAppSelector(repositoryNameSelector);

  return (
    <div css={containerStyle}>
      <Text
        variant="headingLG"
        css={textStyle}
        noWrap
        overflow="ellipsis"
        title={repositoryName ?? undefined}
      >
        {repositoryName}
      </Text>
    </div>
  );
};
