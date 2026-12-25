// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

// @vitest-environment jsdom
import { LoreFileAction } from "@lore-vcs/sdk/types/enums";
import { revisionSides } from "@renderer/state/actions/revisionChanges";
import i18n from "@renderer/utils/i18n";
import { render, screen, fireEvent } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { it, expect, vi } from "vitest";

import { RevisionDetails } from "../RevisionDetails";

import type { ComponentProps, ReactNode } from "react";

vi.mock("virtua", () => ({
  Virtualizer: ({
    data,
    children,
  }: {
    data: ArrayLike<unknown>;
    children: (item: unknown, index: number) => ReactNode;
  }) => <>{Array.from(data, children)}</>,
}));
vi.mock("@renderer/state/hooks", () => ({
  useAppSelector: (select: () => unknown) => select(),
}));
vi.mock("@renderer/state/selectors/lastLoadedRepositorySelector", () => ({
  lastLoadedRepositoryRepositoryPathSelector: () => "/repo",
  lastLoadedRepositoryStatusRevisionSelector: () => ({ repository: "repo" }),
  lastLoadedRepositoryServerUrlSelector: () => null,
}));
vi.mock("../RevisionHistoryItem", () => ({ RevisionDescription: () => null }));
vi.mock("@renderer/state/actions/revisionChanges", () => ({
  listRevisionChanges: async () => [
    { path: "src/file.ts", action: LoreFileAction.KEEP },
  ],
  revisionSides: vi.fn(async () => ({
    lines: ["-before", "+after"],
    base: "LF",
    target: "CRLF",
  })),
  loadRevisionPatch: vi.fn(),
}));

it("keeps the history list accessible until a file is clicked, then compares against the parent and returns", async () => {
  const revision = {
    revision: "head",
    parent: ["base"],
    revisionNumber: 2,
    metadata: { timestamp: 1, title: "Update" },
  } as ComponentProps<typeof RevisionDetails>["revision"];
  render(
    <I18nextProvider i18n={i18n}>
      <RevisionDetails revision={revision} filePath="src/file.ts" />
    </I18nextProvider>
  );
  const file = await screen.findByText("src/file.ts");
  expect(revisionSides).not.toHaveBeenCalled();
  fireEvent.click(file);
  await screen.findByText("before");
  screen.getByText("after");
  screen.getByText("base · LF");
  screen.getByText("head · CRLF");
  fireEvent.click(screen.getByRole("button", { name: "Next change" }));
  screen.getByText("1 / 1");
  fireEvent.click(screen.getByRole("button", { name: "Inline" }));
  expect(
    screen.getByRole("button", { name: "Inline" }).getAttribute("aria-pressed")
  ).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "Side by side" }));
  fireEvent.click(screen.getByRole("button", { name: "Previous change" }));
  expect(revisionSides).toHaveBeenCalledWith(
    expect.objectContaining({ parent: "base", revision: "head" }),
    expect.objectContaining({ path: "src/file.ts" }),
    expect.anything()
  );
  fireEvent.click(screen.getByText(/Back to history/));
  expect(screen.queryByText("before")).toBeNull();
  expect(file.isConnected).toBe(true);
});
