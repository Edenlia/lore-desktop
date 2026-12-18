// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { themeVars } from "@epicgames/eds-react";

import { spacing } from "./spacing";

import type { Interpolation, Theme } from "@emotion/react";

export const zIndex = {
  menuLevel: 99,
  popoverLevel: 110,
};

export type CssProps = Interpolation<Theme>;

export const centeredBoxStyle: CssProps = {
  display: "flex",
  width: "100%",
  alignItems: "center",
  justifyContent: "center",
};
export const layoutColumnStyle: CssProps = {
  flexDirection: "column",
  overflowY: "auto",
};
export const ellipsisStyle: CssProps = {
  wordBreak: "break-all",
  whiteSpace: "nowrap",
  textOverflow: "ellipsis",
  overflow: "hidden",
};
export const checkBoxWithTextStyle: CssProps = {
  width: "100%",
  label: { width: "100%", alignItems: "center !important" },
};
export const resizeHandleStyle: CssProps = {
  position: "absolute",
  top: 0,
  bottom: 0,
  right: 0,
  height: "100%",
  width: spacing(0.5),
  cursor: "col-resize",
  background: themeVars.color.border.subtle,
  "&:hover": {
    background: themeVars.color.transparent.light["035"],
  },
  "&:focus-visible": {
    outline: `2px solid ${themeVars.color.border.focus.default}`,
    outlineOffset: 1,
  },
};
export const alignedItemsWithSpacingStyle: CssProps = {
  display: "flex",
  alignItems: "center",
  gap: spacing(),
};

// Lets a long server name in the title break so the header search and
// New repository button keep their room.
export const pageTitleStyle: CssProps = {
  paddingRight: spacing(2),
  overflowWrap: "anywhere",
};

export const criticalDialogTextStyle: CssProps = {
  color: themeVars.color.foreground.critical,
  marginTop: spacing(),
};
export const notDisplayedStyle: CssProps = { display: "none" };

export const markdownContentStyle: CssProps = {
  fontSize: themeVars.typography.text.size["md"],
  lineHeight: themeVars.size.lineHeight[165],
  letterSpacing: themeVars.typography.text.letterSpacing["md"],
  color: themeVars.color.foreground.primary,
  whiteSpace: "normal",
  display: "block",
  "& p": {
    margin: 0,
    marginBottom: themeVars.size.dimension[16],
  },
  "& p:last-child": {
    marginBottom: 0,
  },
  "& strong": {
    fontWeight: themeVars.font.weight.bold,
  },
  "& em": {
    fontStyle: "italic",
  },
  "& h1, & h2, & h3, & h4, & h5, & h6": {
    fontFamily: themeVars.font.family.base,
    fontWeight: themeVars.font.weight.bold,
    lineHeight: themeVars.size.lineHeight[120],
  },
  "& h1": {
    fontSize: themeVars.typography.heading.size["2xl"],
    letterSpacing: themeVars.typography.heading.letterSpacing["2xl"],
    marginTop: themeVars.size.dimension[32],
    marginBottom: themeVars.size.dimension[18],
  },
  "& h2": {
    fontSize: themeVars.typography.heading.size["xl"],
    letterSpacing: themeVars.typography.heading.letterSpacing["xl"],
    marginTop: themeVars.size.dimension[24],
    marginBottom: themeVars.size.dimension[14],
  },
  "& h3": {
    fontSize: themeVars.typography.heading.size["lg"],
    letterSpacing: themeVars.typography.heading.letterSpacing["lg"],
    marginTop: themeVars.size.dimension[24],
    marginBottom: themeVars.size.dimension[12],
  },
  "& h4": {
    fontSize: themeVars.typography.heading.size["md"],
    letterSpacing: themeVars.typography.heading.letterSpacing["md"],
    marginTop: themeVars.size.dimension[16],
    marginBottom: themeVars.size.dimension[10],
  },
  "& h5": {
    fontSize: themeVars.typography.heading.size["sm"],
    letterSpacing: themeVars.typography.heading.letterSpacing["sm"],
    marginTop: themeVars.size.dimension[16],
    marginBottom: themeVars.size.dimension[8],
  },
  "& h6": {
    fontSize: themeVars.typography.heading.size["sm"],
    letterSpacing: themeVars.typography.heading.letterSpacing["sm"],
    marginTop: themeVars.size.dimension[16],
    marginBottom: themeVars.size.dimension[8],
  },
  "& h1:first-child, & h2:first-child, & h3:first-child, & h4:first-child, & h5:first-child, & h6:first-child":
    {
      marginTop: 0,
    },
  "& h1 + h2, & h1 + h3, & h1 + h4, & h1 + h5, & h1 + h6": {
    marginTop: themeVars.size.dimension[16],
  },
  "& h2 + h3, & h2 + h4, & h2 + h5, & h2 + h6": {
    marginTop: themeVars.size.dimension[12],
  },
  "& h3 + h4, & h3 + h5, & h3 + h6, & h4 + h5, & h4 + h6, & h5 + h6": {
    marginTop: themeVars.size.dimension[8],
  },
  "& code": {
    fontFamily: themeVars.font.family.code,
    backgroundColor: themeVars.color.neutral[300],
    padding: spacing(0.25, 0.5),
    borderRadius: spacing(0.5),
    fontSize: themeVars.typography.code.md,
    lineHeight: themeVars.size.lineHeight[165],
  },
  "& pre": {
    backgroundColor: themeVars.color.neutral[300],
    padding: spacing(2),
    borderRadius: spacing(1),
    overflow: "auto",
    marginBottom: themeVars.size.dimension[16],
  },
  "& pre:last-child": {
    marginBottom: 0,
  },
  "& pre code": {
    backgroundColor: "transparent",
    padding: 0,
    lineHeight: themeVars.size.lineHeight[150],
  },
  "& ul, & ol": {
    margin: 0,
    marginBottom: themeVars.size.dimension[16],
    padding: 0,
    paddingInlineStart: themeVars.size.dimension[24],
    display: "block",
    gridAutoRows: "unset",
  },
  "& ul:last-child, & ol:last-child": {
    marginBottom: 0,
  },
  "& ul ul, & ul ol, & ol ul, & ol ol": {
    paddingInlineStart: themeVars.size.dimension[32],
  },
  "& li": {
    margin: 0,
    padding: 0,
    lineHeight: themeVars.size.lineHeight[165],
  },
  "& li:not(:last-child)": {
    marginBottom: themeVars.size.dimension[6],
  },
  "& a": {
    color: themeVars.color.foreground.accent,
    textDecoration: "none",
    "&:hover": {
      textDecoration: "underline",
    },
  },
  "& blockquote": {
    color: themeVars.color.transparent.light["035"],
    margin: 0,
    marginBottom: themeVars.size.dimension[16],
    paddingLeft: themeVars.size.dimension[12],
    position: "relative",
    "&::before": {
      background: themeVars.color.transparent.light["035"],
      content: "''",
      borderRadius: themeVars.size.borderRadius[8],
      width: "3px",
      display: "block",
      position: "absolute",
      top: 0,
      bottom: 0,
      left: 0,
    },
  },
  "& table": {
    borderCollapse: "collapse",
    width: "auto",
    marginBottom: themeVars.size.dimension[16],
    color: themeVars.color.foreground.primary,
  },
  "& th, & td": {
    border: `1px solid ${themeVars.color.border.subtle}`,
    padding: themeVars.size.dimension[8],
    verticalAlign: "top",
    backgroundColor: themeVars.color.background.fill.faint,
  },
  "& th": {
    color: themeVars.color.foreground.secondary,
    textAlign: "left",
    fontWeight: 600,
  },
};

export const repositoriesTableColumnWidths = {
  // Floor + 1fr: grows to fill, stops at the floor on narrow windows. The floor
  // is no content guarantee — long names wrap (RepositoryRowContent) instead.
  repository: `minmax(${spacing(75)}, 1fr)`,
  server: spacing(30),
  lastUpdated: spacing(50),
  actions: spacing(35),
  hoverActions: spacing(30),
};

export const tableRowStyle: CssProps = {
  display: "grid",
  alignItems: "center",
  borderTop: `2px solid ${themeVars.color.neutral[100]}`,
};

export const tableFirstRowStyle: CssProps = {
  borderTopLeftRadius: spacing(3),
  borderTopRightRadius: spacing(3),
};

export const tableLastRowStyle: CssProps = {
  borderBottomLeftRadius: spacing(3),
  borderBottomRightRadius: spacing(3),
};
