// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  CloudArrowDownIcon,
  EDSProvider,
  FolderClosedIcon,
  FolderMagnifierIcon,
  highDensityThemeClass,
  IconButton,
  Link,
  Skeleton,
  StarFilledIcon,
  StarIcon,
  Tag,
  Text,
  themeVars,
  Tooltip,
  TrashIcon,
} from "@epicgames/eds-react";
import { type SliceRepository } from "@renderer/state/slices/repositoriesSlice";
import { spacing } from "@renderer/theme/spacing";
import { type CssProps } from "@renderer/theme/styles";
import { getFormattedDate } from "@renderer/utils/getFormattedDate";
import { buildLocalRepositoriesByRepoIdUrl } from "@renderer/utils/urlHelpers";
import config from "@shared/config";
import { type RemoteServer } from "@shared/remoteServer";
import { memo, useCallback } from "react";
import { useTranslation } from "react-i18next";
import { generatePath, Link as RouterLink } from "react-router-dom";

const cellStyle: CssProps = {
  padding: spacing(2),
};

// Widest content in the row; no right padding delays horizontal overflow, and
// minWidth 0 lets the name wrap instead of overflowing the next column.
const repositoryCellStyle: CssProps = {
  padding: spacing(2),
  paddingRight: 0,
  minWidth: 0,
};

const repositoryHeaderStyle: CssProps = {
  display: "flex",
  alignItems: "center",
  gap: spacing(2),
  minWidth: 0,
};

// Flex items stay at least as wide as their longest unbreakable run; minWidth 0
// plus `anywhere` wraps names with no spaces or hyphens inside the column.
const repositoryNameStyle: CssProps = {
  minWidth: 0,
  overflowWrap: "anywhere",
};

const repositoryLinkStyle: CssProps = {
  ...repositoryNameStyle,
  display: "block",
  fontWeight: `${themeVars.font.weight.regular} !important`,
  textDecoration: "none !important",
  color: `${themeVars.color.foreground.primary} !important`,
  "&:hover": {
    textDecoration: "underline !important",
  },
};

const orgTagStyle: CssProps = {
  backgroundColor: "transparent",
  border: `${themeVars.size.borderWidth[1]} solid ${themeVars.color.border.subtle}`,
  flexShrink: 0,
};

const rightCellStyle: CssProps = {
  textAlign: "right",
};

const timestampStyle: CssProps = {
  color: themeVars.color.foreground.secondary,
};

const serverCellStyle: CssProps = {
  ...cellStyle,
  ...rightCellStyle,
};

const lastUpdatedCellStyle: CssProps = {
  ...cellStyle,
  display: "flex",
  justifyContent: "flex-end",
  alignItems: "center",
};

const lastUpdatedSkeletonStyle: CssProps = {
  width: "80px",
};

const actionsCellStyle: CssProps = {
  ...cellStyle,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  gap: spacing(2),
};

const hoverActionsCellStyle: CssProps = {
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  opacity: 0,
};

const iconButtonStyle: CssProps = {
  margin: spacing(0, 1),
  width: themeVars.size.dimension.px[24],
  height: themeVars.size.dimension.px[24],
};

const cloneCountInactiveStyle: CssProps = {
  color: themeVars.color.foreground.secondary,
  cursor: "default",
};

const favoriteActiveStyle: CssProps = {
  color: themeVars.color.foreground.accent,
};

export const getServerLabel = (
  serverUrl: string | null,
  servers: RemoteServer[],
  isLocalOnly?: boolean
): string => {
  if (isLocalOnly) return "Local only";
  if (!serverUrl) return "Unknown";
  try {
    const endpoint = new URL(serverUrl);
    return (
      servers.find((s) => {
        try {
          const other = new URL(s.url);
          return (
            other.protocol === endpoint.protocol && other.host === endpoint.host
          );
        } catch {
          return s.url === endpoint.host;
        }
      })?.name ?? endpoint.host
    );
  } catch {
    return "Other";
  }
};

interface IRepositoryRowContentProps {
  repo: SliceRepository;
  servers: RemoteServer[];
  isFavorite: boolean;
  cloneCount?: number;
  // Unix-ms; undefined = not yet resolved, null = no timestamp available.
  lastUpdated?: number | null;
  onToggleFavorite?: (repo: SliceRepository) => void;
  onOpen?: (repo: SliceRepository) => void;
  onClone?: (repo: SliceRepository) => void;
  onDelete?: (repo: SliceRepository) => void;
  onOpenFolder?: (repo: SliceRepository) => void;
  // Missing-row actions (replace the hover actions when repo.isMissing).
  onLocate?: (repo: SliceRepository) => void;
  onReclone?: (repo: SliceRepository) => void;
  onRemove?: (repo: SliceRepository) => void;
  showServerColumn?: boolean;
}

export const RepositoryRowContent = memo(function RepositoryRowContent({
  repo,
  servers,
  isFavorite,
  cloneCount,
  lastUpdated,
  onToggleFavorite,
  onOpen,
  onClone,
  onDelete,
  onOpenFolder,
  onLocate,
  onReclone,
  onRemove,
  showServerColumn = true,
}: IRepositoryRowContentProps) {
  const { t } = useTranslation();
  const serverLabel = getServerLabel(repo.serverUrl, servers, repo.isLocalOnly);

  const handleOpen = useCallback(
    (e: React.MouseEvent) => {
      if (!onOpen) return;
      e.preventDefault();
      onOpen(repo);
    },
    [onOpen, repo]
  );

  const handleClone = useCallback(() => {
    onClone?.(repo);
  }, [onClone, repo]);

  const handleToggleFavorite = useCallback(() => {
    onToggleFavorite?.(repo);
  }, [onToggleFavorite, repo]);

  const handleDelete = useCallback(() => {
    onDelete?.(repo);
  }, [onDelete, repo]);

  const handleOpenFolder = useCallback(() => {
    onOpenFolder?.(repo);
  }, [onOpenFolder, repo]);

  const handleLocate = useCallback(() => {
    onLocate?.(repo);
  }, [onLocate, repo]);

  const handleReclone = useCallback(() => {
    onReclone?.(repo);
  }, [onReclone, repo]);

  const handleRemove = useCallback(() => {
    onRemove?.(repo);
  }, [onRemove, repo]);

  const isMissing = !!repo.isMissing;
  const hasHoverActions = !!(
    onToggleFavorite ||
    onDelete ||
    onOpenFolder ||
    onLocate ||
    onReclone ||
    onRemove
  );
  // The cell still renders to hold its grid column. Deleting or opening a
  // half-written clone would race the worker writing it.
  const showHoverButtons = !repo.isCloning && !isMissing;

  return (
    <>
      <div css={repositoryCellStyle}>
        <div css={repositoryHeaderStyle}>
          {/* Remote-list rows synthesize an empty path, so they get no tooltip. */}
          <Tooltip
            label={repo.repositoryPath}
            disabled={!repo.repositoryPath}
            side="bottom"
          >
            {/* A missing clone can't be opened, so its name doesn't link. */}
            {repo.statusRevision?.branchName && !isMissing ? (
              <Link
                as={RouterLink}
                to={generatePath(config.paths.frontend.repositoryFilesBrowser, {
                  repositoryId: repo.id,
                  hashOrBranch: repo.statusRevision.branchName,
                  "*": "",
                })}
                css={repositoryLinkStyle}
                onClick={handleOpen}
              >
                <Text variant="paragraphMD" css={repositoryNameStyle}>
                  {repo.repositoryName}
                </Text>
              </Link>
            ) : (
              <Text variant="paragraphMD" css={repositoryNameStyle}>
                {repo.repositoryName}
              </Text>
            )}
          </Tooltip>
          {repo.orgName && <Tag label={repo.orgName} css={orgTagStyle} />}
          {repo.isCloning && <Tag label={t("clone.row.cloning")} />}
          {isMissing && (
            <Tag label={t("repositories.missing.tag")} color="amber" />
          )}
        </div>
      </div>
      {showServerColumn && (
        <div css={serverCellStyle}>
          <Tag label={serverLabel} />
        </div>
      )}
      {onClone && (
        <div css={actionsCellStyle}>
          {cloneCount !== undefined &&
            (cloneCount > 0 ? (
              <Link
                as={RouterLink}
                to={buildLocalRepositoriesByRepoIdUrl(repo.id)}
                variant="secondary"
              >
                <Text variant="paragraphMD">{cloneCount}</Text>
              </Link>
            ) : (
              <Text variant="paragraphMD" css={cloneCountInactiveStyle}>
                {cloneCount}
              </Text>
            ))}
          <Tooltip
            label={t(
              repo.isCloning
                ? "clone.button.cloningTooltip"
                : "clone.button.cloneTooltip",
              { repoName: repo.repositoryName }
            )}
          >
            <IconButton
              aria-label="clone"
              variant="ghost"
              icon={<CloudArrowDownIcon />}
              onClick={handleClone}
              disabled={repo.isCloning}
              round
              css={iconButtonStyle}
            />
          </Tooltip>
        </div>
      )}
      <div css={lastUpdatedCellStyle}>
        {/* No skeleton for missing rows: the timestamp lookup needs the folder,
            so an unresolved one would load forever. */}
        {lastUpdated === undefined &&
        repo.repositoryPath &&
        !repo.isCloning &&
        !isMissing ? (
          <Skeleton size={14} css={lastUpdatedSkeletonStyle} />
        ) : (
          <Text variant="paragraphMD" css={timestampStyle}>
            {lastUpdated != null ? getFormattedDate(lastUpdated) : "—"}
          </Text>
        )}
      </div>
      {hasHoverActions && (
        <EDSProvider themeClass={highDensityThemeClass}>
          <div css={hoverActionsCellStyle}>
            {isMissing && onLocate && (
              <Tooltip label={t("repositories.missing.locateTooltip")}>
                <IconButton
                  aria-label={t("repositories.missing.locateTooltip")}
                  variant="ghost"
                  icon={<FolderMagnifierIcon />}
                  onClick={handleLocate}
                  round
                  css={iconButtonStyle}
                />
              </Tooltip>
            )}
            {/* Re-clone needs a remote; local-only clones have nothing to pull. */}
            {isMissing && onReclone && repo.serverUrl && !repo.isLocalOnly && (
              <Tooltip label={t("repositories.missing.recloneTooltip")}>
                <IconButton
                  aria-label={t("repositories.missing.recloneTooltip")}
                  variant="ghost"
                  icon={<CloudArrowDownIcon />}
                  onClick={handleReclone}
                  round
                  css={iconButtonStyle}
                />
              </Tooltip>
            )}
            {isMissing && onRemove && (
              <Tooltip label={t("repositories.missing.removeTooltip")}>
                <IconButton
                  aria-label={t("repositories.missing.removeTooltip")}
                  variant="ghost"
                  icon={<TrashIcon />}
                  onClick={handleRemove}
                  round
                  css={iconButtonStyle}
                />
              </Tooltip>
            )}
            {showHoverButtons && onDelete && (
              <Tooltip label={t("repositories.delete.tooltip")}>
                <IconButton
                  aria-label={t("repositories.delete.tooltip")}
                  variant="ghost"
                  icon={<TrashIcon />}
                  onClick={handleDelete}
                  round
                  css={iconButtonStyle}
                />
              </Tooltip>
            )}
            {!repo.isCloning && onOpenFolder && (
              <Tooltip label={t("repositories.showInFolder.tooltip")}>
                <IconButton
                  aria-label={t("repositories.showInFolder.tooltip")}
                  variant="ghost"
                  icon={<FolderClosedIcon />}
                  onClick={handleOpenFolder}
                  round
                  css={iconButtonStyle}
                />
              </Tooltip>
            )}
            {showHoverButtons && onToggleFavorite && (
              <Tooltip
                label={t(
                  isFavorite
                    ? "repositories.favorites.remove"
                    : "repositories.favorites.add"
                )}
              >
                <IconButton
                  aria-label={t(
                    isFavorite
                      ? "repositories.favorites.remove"
                      : "repositories.favorites.add"
                  )}
                  variant="ghost"
                  icon={isFavorite ? <StarFilledIcon /> : <StarIcon />}
                  onClick={handleToggleFavorite}
                  round
                  css={[iconButtonStyle, isFavorite && favoriteActiveStyle]}
                />
              </Tooltip>
            )}
          </div>
        </EDSProvider>
      )}
    </>
  );
});
