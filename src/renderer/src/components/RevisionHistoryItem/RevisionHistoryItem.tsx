// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import {
  ArrowUpLeftArrowDownRightCollideIcon,
  ClockIcon,
  UiHeavyCheckIconXS,
  ChevronDownIcon,
  ChevronRightIcon,
  Text,
  themeVars,
  Tooltip,
} from "@epicgames/eds-react";
import { spacing } from "@renderer/theme/spacing";
import { type CssProps, markdownContentStyle } from "@renderer/theme/styles";
import { getAvatarColor } from "@renderer/utils/avatarColors";
import { getFormattedDate } from "@renderer/utils/getFormattedDate";
import { resolveDisplayName } from "@renderer/utils/resolveDisplayName";
import { forwardRef, memo, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

import { RevisionHistoryItemCTAConnected } from "../connected/RevisionHistoryItemCTAConnected";
import { OverridableSlot } from "../plugins/OverridableSlot";
import { UserAvatar } from "../UserAvatar";
import { DescriptionImage, descriptionUrlTransform } from "./DescriptionImage";
import {
  REVISION_COLUMNS_NARROW,
  REVISION_COLUMNS_WIDE,
  REVISION_TITLE_COLUMN,
  revisionsNarrowQuery,
} from "./revisionGridColumns";
import { safeMarkdownComponents } from "./safeMarkdownLink";

import type { AvatarProps } from "@epicgames/eds-react";
import type { LoreRevisionHistoryEntryEventData } from "@lore-vcs/sdk/types/events";
import type { RevisionHistoryMetadataResolved } from "@renderer/state/selectors/lastLoadedRepositoryRevisionsSelector";
import type { ComponentProps, CSSProperties, ReactNode } from "react";
import type { Components } from "react-markdown";

const revisionItemIconWrapperStyle: CssProps = {
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  backgroundImage: `linear-gradient(to bottom, ${themeVars.color.foreground.accent} 50%, ${themeVars.color.foreground.accent} 100%)`,
  backgroundPosition: "5px",
  backgroundSize: "1px 100%",
  backgroundRepeat: "repeat-y",
  height: "100%",
  width: "10px",
};

const revisionItemExpandedIconStyle: CssProps = {
  display: "block",
  gridColumn: "1 / 2",
  backgroundImage: `linear-gradient(to bottom, ${themeVars.color.foreground.accent} 50%, ${themeVars.color.foreground.accent} 100%)`,
  backgroundPosition: "5px",
  backgroundSize: "1px 100%",
  backgroundRepeat: "repeat-y",
};

const revisionItemExpandedContentStyle: CssProps = {
  gridColumn: "2 / -1",
  background: themeVars.color.neutral[200],
  padding: spacing(1, 2),
  overflow: "hidden",
  height: "100%",
};

const revisionItemIconStyle: CssProps = {
  display: "inline-block",
  content: '" "',
  width: "10px",
  height: "10px",
  border: `1px solid ${themeVars.color.foreground.accent}`,
  borderRadius: "100%",
  background: themeVars.color.neutral[100],
  position: "relative",
  zIndex: 1,
};

const revisionItemChevronStyle: CssProps = {
  marginLeft: spacing(2),
};

const emptyChevronBoxStyle: CssProps = {
  width: themeVars.size.dimension.px[16],
};

const revisionItemWrapperStyle: CssProps = {
  display: "grid",
  gridTemplateColumns: "18px 1fr",
  // Fill the panel so the row's 1fr column doesn't shrink-to-fit and collapse.
  width: "100%",
};

const revisionItemRowStyle: CssProps = {
  display: "grid",
  gridTemplateColumns: `24px ${REVISION_TITLE_COLUMN} ${REVISION_COLUMNS_WIDE}`,
  [revisionsNarrowQuery]: {
    gridTemplateColumns: `24px ${REVISION_TITLE_COLUMN} ${REVISION_COLUMNS_NARROW}`,
  },
  gridAutoRows: "auto",
  columnGap: spacing(4),
  alignItems: "center",
  "&:hover": {
    "& > *:last-child": {
      opacity: 1,
    },
  },
};

const revisionItemTitleStyle: CssProps = {
  wordBreak: "break-all",
  whiteSpace: "nowrap",
  textOverflow: "ellipsis",
  overflow: "hidden",
};

const revisionItemUserStyle: CssProps = {
  display: "flex",
  width: "100%",
  alignItems: "center",
  // min-width:0 so the username ellipsizes instead of widening the cell.
  minWidth: 0,
  overflow: "hidden",
};

const revisionItemUsernameStyle: CssProps = {
  wordBreak: "break-all",
  whiteSpace: "nowrap",
  textOverflow: "ellipsis",
  overflow: "hidden",
  paddingLeft: spacing(2),
  minWidth: 0,
};

const revisionItemDateStyle: CssProps = {
  whiteSpace: "nowrap",
  textOverflow: "ellipsis",
  overflow: "hidden",
  minWidth: 0,
};

const revisionItemContentStyle: CssProps = {
  minHeight: "32px",
  background: themeVars.color.background.fill.faint,
  borderTop: `1px solid ${themeVars.color.neutral[100]}`,
  "&:hover": {
    background: themeVars.color.neutral[300],
  },
};

const avatarStyle: CssProps = {
  span: {
    fontSize: themeVars.size.font[10],
    lineHeight: 1,
  },
};

const avatarProps: Omit<AvatarProps, "label"> = { size: "sm" };

const revisionCtaContainerStyle: CssProps = {
  opacity: 0,
  display: "flex",
  alignItems: "center",
  justifyContent: "flex-end",
  gap: spacing(),
  flexWrap: "nowrap",
  "& > *": { flexShrink: 0 },
  paddingRight: spacing(2),
};

const clockIconWrapperStyle: CssProps = {
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  color: themeVars.color.background.default,
};

const dashedLineColor = themeVars.color.border.subtle;

const iconWrapperNewerThanCurrentFirstStyle: CssProps = {
  backgroundImage: `linear-gradient(to bottom, transparent 0, transparent 16px, ${dashedLineColor} 16px, ${dashedLineColor} 21px, transparent 21px, transparent 24px, ${dashedLineColor} 24px, ${dashedLineColor} 29px, transparent 29px, transparent 100%)`,
};

const iconWrapperNewerThanCurrentStyle: CssProps = {
  backgroundImage: `repeating-linear-gradient(to bottom, ${dashedLineColor} 0, ${dashedLineColor} 5px, transparent 5px, transparent 8px)`,
};

const iconWrapperCurrentNotFirstStyle: CssProps = {
  backgroundImage: `linear-gradient(to top, ${themeVars.color.foreground.accent} 0, transparent 25px), linear-gradient(to top, transparent 0, transparent 16px, ${dashedLineColor} 16px, ${dashedLineColor} 21px, transparent 21px, transparent 24px, ${dashedLineColor} 24px, ${dashedLineColor} 29px, transparent 29px, transparent 100%)`,
};

const iconWrapperFirstStyle: CssProps = {
  backgroundImage: `linear-gradient(to bottom, transparent 20px, ${themeVars.color.foreground.accent} 0, ${themeVars.color.foreground.accent} 100%)`,
};

const iconWrapperDefaultStyle: CssProps = {
  backgroundImage: `linear-gradient(to bottom, ${themeVars.color.foreground.accent} 50%, ${themeVars.color.foreground.accent} 100%)`,
};

const iconCurrentFirstStyle: CssProps = {
  border: `1px solid ${themeVars.color.background.fill.success.primary}`,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
};

// Conflict marker for a same-number local↔remote pair. Sits on the timeline in
// place of the circular node; opaque background masks the vertical line behind.
const revisionConflictIconStyle: CssProps = {
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  color: themeVars.color.foreground.warning,
  background: themeVars.color.neutral[100],
  position: "relative",
  zIndex: 1,
};

const iconCurrentStyle: CssProps = {
  background: themeVars.color.background.fill.warning.primary,
  border: "none",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  width: "22px",
  height: "16px",
  padding: "0 3px",
  borderRadius: "8px",
};

type RemarkPlugins = NonNullable<
  ComponentProps<typeof ReactMarkdown>["remarkPlugins"]
>;
const remarkPlugins: RemarkPlugins = [remarkGfm];

// Links get the untrusted-markdown filter; images load only crowd:// content
// main reads from the repository store.
const markdownComponents: Components = {
  a: safeMarkdownComponents.a,
  img: DescriptionImage,
};

// The expanded row clips (overflow: hidden) and gfm tables size to their
// content, so wide tables scroll here instead of being cut off.
const descriptionScrollStyle: CssProps = {
  overflowX: "auto",
  minWidth: 0,
  maxWidth: "100%",
};

export function RevisionDescription({ message }: { message: string }) {
  return (
    <div
      css={[markdownContentStyle, descriptionScrollStyle]}
      data-testid="revision-description"
    >
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        components={markdownComponents}
        urlTransform={descriptionUrlTransform}
      >
        {message}
      </ReactMarkdown>
    </div>
  );
}

export interface RevisionHistoryItemProps {
  revision: LoreRevisionHistoryEntryEventData;
  metadata: RevisionHistoryMetadataResolved;
  isFirst: boolean;
  isLast: boolean;
  details?: ReactNode;
  isSelected: boolean;
  isCurrent: boolean;
  isNewerThanCurrent: boolean;
  isConflicting?: boolean;
  isBranchPoint?: boolean;
  branchPointBranchName?: string;
  // Current branch's creator (userId seeds avatar color, username is the name).
  branchPointUser?: { username?: string; userId?: string };
  isLocalOnly?: boolean;
  localIdentity?: string;
  onClick: (revision: LoreRevisionHistoryEntryEventData) => void;
  style?: CSSProperties;
}

export const RevisionHistoryItem = memo(
  forwardRef<HTMLDivElement, RevisionHistoryItemProps>(
    (
      {
        revision,
        metadata,
        isFirst,
        isLast,
        details,
        isSelected,
        isCurrent,
        isNewerThanCurrent,
        isConflicting = false,
        isBranchPoint = false,
        branchPointBranchName,
        branchPointUser,
        isLocalOnly = false,
        localIdentity,
        onClick,
        style = {},
      },
      ref
    ) => {
      const { t } = useTranslation();
      const [hasHovered, setHasHovered] = useState(false);

      // CR merges record the service account as creator/committer and the person
      // as merged-by, so prefer merged-by; direct commits fall back to
      // created-by, then committed-by.
      let username = metadata["merged-by-username"];
      let userId = metadata["merged-by"];

      if (!metadata["merged-by"]) {
        username = metadata["created-by-username"];
        userId = metadata["created-by"];
      }

      if (!userId) {
        username = metadata["committed-by-username"];
        userId = metadata["committed-by"];
      }

      // Attribute the fork row to the branch creator, not the fork commit's author.
      if (isBranchPoint) {
        username = branchPointUser?.username;
        userId = branchPointUser?.userId ?? "";
      }

      const displayName = resolveDisplayName({
        isLocalOnly,
        localIdentity,
        userId,
        resolvedName: username,
      });

      // The branch-point row is static: never expandable/selectable.
      const canExpand = !isBranchPoint;
      const isExpanded = isSelected && canExpand && details !== null;
      const showBottomRadius = isLast && !isExpanded;

      let iconWrapperCss: CssProps;
      if (isNewerThanCurrent && isFirst) {
        iconWrapperCss = iconWrapperNewerThanCurrentFirstStyle;
      } else if (isNewerThanCurrent) {
        iconWrapperCss = iconWrapperNewerThanCurrentStyle;
      } else if (isCurrent && !isFirst) {
        iconWrapperCss = iconWrapperCurrentNotFirstStyle;
      } else if (isFirst) {
        iconWrapperCss = iconWrapperFirstStyle;
      } else {
        iconWrapperCss = iconWrapperDefaultStyle;
      }

      let iconCss: CssProps | undefined;
      if (isCurrent && isFirst) {
        iconCss = iconCurrentFirstStyle;
      } else if (isCurrent) {
        iconCss = iconCurrentStyle;
      }

      return (
        <div ref={ref} css={revisionItemWrapperStyle} style={style}>
          <div css={[revisionItemIconWrapperStyle, iconWrapperCss]}>
            {isConflicting ? (
              <div css={revisionConflictIconStyle}>
                <ArrowUpLeftArrowDownRightCollideIcon size={16} />
              </div>
            ) : (
              !isNewerThanCurrent && (
                <div css={[revisionItemIconStyle, iconCss]}>
                  {isCurrent && isFirst && (
                    <UiHeavyCheckIconXS width="6" height="6" />
                  )}
                  {isCurrent && !isFirst && (
                    <div css={clockIconWrapperStyle}>
                      <ClockIcon size={16} />
                    </div>
                  )}
                </div>
              )
            )}
          </div>
          <div
            css={[revisionItemRowStyle, revisionItemContentStyle]}
            style={{
              borderTopLeftRadius: isFirst ? spacing(3) : 0,
              borderTopRightRadius: isFirst ? spacing(3) : 0,
              borderBottomLeftRadius: showBottomRadius ? spacing(3) : 0,
              borderBottomRightRadius: showBottomRadius ? spacing(3) : 0,
              cursor: canExpand ? "pointer" : "default",
              boxShadow:
                isSelected && details === null
                  ? "inset 3px 0 currentColor"
                  : undefined,
            }}
            onClick={() => onClick(revision)}
            onMouseEnter={() => {
              if (!hasHovered) setHasHovered(true);
            }}
          >
            <div css={revisionItemChevronStyle}>
              {canExpand ? (
                isExpanded ? (
                  <ChevronDownIcon size={16} />
                ) : (
                  <ChevronRightIcon size={16} />
                )
              ) : (
                <div css={emptyChevronBoxStyle} />
              )}
            </div>
            <Tooltip
              disabled={!isConflicting}
              label={t("revisions.conflictTooltip")}
            >
              <Text
                variant="listMD"
                color={isConflicting ? "warning" : undefined}
                css={revisionItemTitleStyle}
              >
                {isBranchPoint ? (
                  <Trans
                    i18nKey="revisions.branchedFrom"
                    t={t}
                    values={{
                      user: displayName,
                      branch: branchPointBranchName ?? "",
                      number: revision.revisionNumber,
                    }}
                    components={{ strong: <strong /> }}
                  />
                ) : metadata.mergeFrom ? (
                  <Trans
                    i18nKey="revisions.mergeTitle"
                    t={t}
                    values={{
                      from: metadata.mergeFrom,
                      to: metadata.mergeTo,
                    }}
                    components={{
                      strong: <strong />,
                    }}
                  />
                ) : metadata.revertedFrom ? (
                  <Trans
                    i18nKey="revisions.revertTitle"
                    t={t}
                    values={{ revision: metadata.revertedFrom }}
                    components={{ strong: <strong /> }}
                  />
                ) : metadata.cherryPickedFrom ? (
                  <Trans
                    i18nKey="revisions.cherryPickTitle"
                    t={t}
                    values={{ revision: metadata.cherryPickedFrom }}
                    components={{ strong: <strong /> }}
                  />
                ) : (
                  metadata.title
                )}
              </Text>
            </Tooltip>
            <div css={revisionItemUserStyle}>
              <UserAvatar
                rootCss={avatarStyle}
                userName={displayName}
                avatarColor={getAvatarColor(userId || displayName || "?")}
                avatarProps={avatarProps}
              />
              <Tooltip disabled={!displayName} label={displayName}>
                <Text variant="listMD" css={revisionItemUsernameStyle}>
                  {displayName}
                </Text>
              </Tooltip>
            </div>
            <Text variant="listMD" css={revisionItemDateStyle}>
              {getFormattedDate(metadata["timestamp"])}
            </Text>
            <Text variant="listMD">{revision.revisionNumber}</Text>
            <Text variant="listMD">{revision.revision.slice(0, 7)}</Text>
            <div css={revisionCtaContainerStyle}>
              <OverridableSlot
                tag="revision-row.actions"
                revisionHash={revision.revision}
                revisionNumber={revision.revisionNumber}
              >
                {hasHovered && (
                  <RevisionHistoryItemCTAConnected
                    revision={revision}
                    metadata={metadata}
                    isBranchPoint={isBranchPoint}
                  />
                )}
              </OverridableSlot>
            </div>
          </div>
          {isExpanded && (
            <>
              <div
                css={revisionItemExpandedIconStyle}
                style={{ borderBottomLeftRadius: isLast ? spacing(3) : 0 }}
              />
              <div
                css={revisionItemExpandedContentStyle}
                style={{
                  borderBottomLeftRadius: isLast ? spacing(3) : 0,
                  borderBottomRightRadius: isLast ? spacing(3) : 0,
                }}
              >
                {metadata.message && (
                  <RevisionDescription message={metadata.message} />
                )}
                {details}
              </div>
            </>
          )}
        </div>
      );
    }
  ),
  (prev, next) =>
    // Stable identity; comparing it prevents a row holding a stale closure.
    prev.onClick === next.onClick &&
    prev.revision.revision === next.revision.revision &&
    prev.metadata === next.metadata &&
    prev.details === next.details &&
    prev.isSelected === next.isSelected &&
    prev.isCurrent === next.isCurrent &&
    prev.isFirst === next.isFirst &&
    prev.isLast === next.isLast &&
    prev.isNewerThanCurrent === next.isNewerThanCurrent &&
    prev.isConflicting === next.isConflicting &&
    prev.isBranchPoint === next.isBranchPoint &&
    prev.branchPointBranchName === next.branchPointBranchName &&
    prev.branchPointUser === next.branchPointUser &&
    prev.isLocalOnly === next.isLocalOnly &&
    prev.localIdentity === next.localIdentity
);
