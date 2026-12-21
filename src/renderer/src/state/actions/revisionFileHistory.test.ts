// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { expect, it, vi } from "vitest";

import { readFileHistory } from "./revisionFileHistory";

import type { AwaitLoreInvokeOptions } from "@renderer/utils/awaitLoreInvoke";

const invoke = vi.fn();
vi.mock("@renderer/utils/awaitLoreInvoke", () => ({
  awaitLoreInvoke: (options: AwaitLoreInvokeOptions<unknown>) =>
    invoke(options),
}));

it("pages from the first unseen revision with the name the file had at that revision", async () => {
  const signal = new AbortController().signal;
  invoke.mockImplementation(async ({ args, onEvent }) => {
    const paging = Boolean(args.loreLibArgs.revision);
    expect(args.loreLibArgs).toEqual(
      paging
        ? { path: "/repo/src/old.ts", revision: "add", length: 2 }
        : { path: "/repo/src/new.ts", branch: "release", length: 2 }
    );
    const history = [
      ["src/new.ts", "move", "Rename", "release"],
      ["src/old.ts", "add", "Add", "release"],
      ["src/old.ts", "ancestor", "Earlier", "main"],
    ];
    for (const [path, revision, title, branch] of history.slice(
      paging ? 1 : 0,
      paging ? 3 : 2
    )) {
      onEvent({
        tag: LoreEventTag.FILE_HISTORY,
        data: { revision, path, parent: ["base", "0"] },
      });
      for (const [key, data] of [
        ["branch", branch],
        ["message", title + "\nBody"],
      ]) {
        onEvent({ tag: LoreEventTag.METADATA, data: { key, value: { data } } });
      }
    }
  });
  const { entries, next } = await readFileHistory(
    "/repo",
    "repo",
    "release",
    { path: "src/new.ts" },
    signal,
    1
  );
  expect(entries).toMatchObject([
    { revision: "move", metadata: { title: "Rename", message: "Body" } },
  ]);
  expect(next).toMatchObject({ revision: "add", path: "src/old.ts" });
  const last = await readFileHistory(
    "/repo",
    "repo",
    "release",
    next!,
    signal,
    1
  );
  expect(last.entries.map((entry) => entry.revision)).toEqual(["add"]);
  expect(last.next).toBeUndefined();
});
