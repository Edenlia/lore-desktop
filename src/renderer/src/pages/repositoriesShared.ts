// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { type FilterType } from "@renderer/components/RepositoriesSidebar";
import { useDebouncedSearch } from "@renderer/hooks/useDebouncedSearch";
import { type SliceRepository } from "@renderer/state/slices/repositoriesSlice";
import { spacing } from "@renderer/theme/spacing";
import { type CssProps } from "@renderer/theme/styles";
import { filterRepositoriesByQuery } from "@renderer/utils/filterRepositoriesByQuery";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

export const layoutStyle: CssProps = {
  height: "100%",
  alignItems: "center",
  justifyContent: "center",
  gap: spacing(2.5),
};

export const pageStyle: CssProps = {
  display: "flex",
  flexDirection: "row",
  height: "100%",
  overflow: "hidden",
};

export const mainStyle: CssProps = {
  display: "flex",
  flexDirection: "column",
  flex: 1,
  minWidth: 0,
  overflow: "hidden",
};

// Wraps rather than clipping the New repository button when the content area
// is too narrow (minimum window size, zoomed in).
export const mainHeaderStyle: CssProps = {
  display: "flex",
  flexDirection: "row",
  flexWrap: "wrap",
  rowGap: spacing(2),
  alignItems: "center",
  padding: spacing(2, 2),
};

export const mainHeaderActionsStyle: CssProps = {
  marginLeft: "auto",
  display: "flex",
  flexShrink: 0,
  gap: spacing(1),
};

export const tableContainerStyle: CssProps = {
  flex: 1,
  overflow: "hidden",
  padding: spacing(2, 2, 1, 2),
};

export const searchInputStyle: CssProps = {
  flex: 1,
  margin: spacing(0, 2),
};

// Without a floor the search shrinks to its icon on narrow windows and its
// field runs under the New repository button.
export const mainHeaderSearchInputStyle: CssProps = {
  ...searchInputStyle,
  minWidth: spacing(40),
};

const SEARCH_DEBOUNCE_MS = 300;

export function useRepositoriesFilter(
  repos: SliceRepository[],
  // Holds the current user's username (auth token preferredUsername), not an org
  // name. A personal repo's orgName equals it, so it's compared to both orgName
  // and creatorUsername below.
  currentUserOrgName: string | null,
  // When set, overrides the sidebar filter and shows only repos with this URC
  // id (used by the "# of Clones → Local" navigation chip).
  repoIdFilter?: string | null
) {
  const [selectedFilter, setSelectedFilter] = useState<FilterType>("all");

  const filteredRepos = useMemo(() => {
    if (repoIdFilter) {
      return repos.filter((r) => r.id === repoIdFilter);
    }
    if (selectedFilter === "all") return repos;
    if (selectedFilter === "favorites") {
      return repos.filter((r) => r.isFavorite);
    }
    if (selectedFilter === "personal") {
      // Local-only repos with no known creator are assumed to be the current user's.
      return repos.filter(
        (r) =>
          (r.isLocalOnly &&
            (!r.creatorUsername || r.creatorUsername === currentUserOrgName)) ||
          (!!currentUserOrgName && r.orgName === currentUserOrgName)
      );
    }
    return repos.filter((r) => r.orgName === selectedFilter.orgName);
  }, [repos, selectedFilter, currentUserOrgName, repoIdFilter]);

  return { selectedFilter, setSelectedFilter, filteredRepos };
}

// The SDK's repositoryList takes no query argument, so matching runs over the
// already fetched list.
export function useRepositoriesSearch(
  repos: SliceRepository[],
  // Identifies the list being viewed (a remote's URL, say); changing it drops
  // the search.
  resetKey?: string
) {
  const { searchValue, searchQuery, handleSearchChange, handleSearchClear } =
    useDebouncedSearch(SEARCH_DEBOUNCE_MS, resetKey);

  const searchedRepos = useMemo(
    () => filterRepositoriesByQuery(repos, searchQuery),
    [repos, searchQuery]
  );

  return {
    searchValue,
    searchQuery,
    handleSearchChange,
    handleSearchClear,
    searchedRepos,
  };
}

export function useRepositoriesEmptyTitle(
  searchQuery: string,
  selectedFilter: FilterType
) {
  const { t } = useTranslation();

  return useMemo(() => {
    if (searchQuery)
      return t("repositories.search.noResults", { query: searchQuery });
    if (selectedFilter === "favorites")
      return t("repositories.favorites.empty");
    return undefined;
  }, [searchQuery, selectedFilter, t]);
}
