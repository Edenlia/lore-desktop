// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import { clearDescriptionImageCache } from "@renderer/utils/descriptionImageCache";
import i18n from "@renderer/utils/i18n";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { RevisionHistoryItem } from "../RevisionHistoryItem";

import type { RevisionHistoryItemProps } from "../RevisionHistoryItem";
import type { RevisionHistoryMetadataResolved } from "@renderer/state/selectors/lastLoadedRepositoryRevisionsSelector";

const REPO_A = "a1".repeat(16);
const REPO_B = "b2".repeat(16);

// DescriptionImage reads the loaded repository's id from the store; it is the
// only store reader this component renders, so the hook returns that id.
const store = vi.hoisted(() => ({
  loadedRepositoryId: undefined as string | undefined,
}));
vi.mock("@renderer/state/hooks", () => ({
  useAppSelector: () => store.loadedRepositoryId,
  useAppDispatch: () => vi.fn(),
}));

// jsdom lacks CSS.escape, which react-aria (EDS Tooltip) calls on mount.
beforeAll(() => {
  if (typeof globalThis.CSS === "undefined") {
    (globalThis as { CSS?: { escape: (s: string) => string } }).CSS = {
      escape: (s: string) => s,
    };
  } else if (typeof globalThis.CSS.escape !== "function") {
    globalThis.CSS.escape = (s: string) => s;
  }
});

const ZERO_HASH =
  "0000000000000000000000000000000000000000000000000000000000000000";

// Leading chars of ArrowUpLeftArrowDownRightCollideIcon's SVG path. EDS icons
// render <svg data-eds-icon> with a <path d="…">, so a prefix match on d
// uniquely identifies the conflict marker among the row's other icons.
const CONFLICT_ICON_PATH_PREFIX = "M16 18.25a.75.75";

const REVISION: RevisionHistoryItemProps["revision"] = {
  revision: "abc1234def5678000000000000000000000000000000000000000000000000ff",
  revisionNumber: 1200,
  parent: [ZERO_HASH, ZERO_HASH],
};

const METADATA: RevisionHistoryMetadataResolved = {
  repositoryId: "repo-1",
  timestamp: 1_700_000_000_000,
  title: "Fix the timeline",
  message: null,
  branch: "main",
  "merged-by": "",
  "created-by": "",
  "committed-by": "",
  "reviewed-by": "",
  "change-request": "",
  "status-checks": "",
};

// Baseline: a plain, non-tip, non-current row so the normal branch renders the
// empty circular node (no inner check/clock icon) — isolates the conflict swap.
const BASE_PROPS: RevisionHistoryItemProps = {
  revision: REVISION,
  metadata: METADATA,
  isFirst: false,
  isLast: false,
  isSelected: false,
  isCurrent: false,
  isNewerThanCurrent: false,
  onClick: vi.fn(),
};

function renderItem(props: Partial<RevisionHistoryItemProps> = {}) {
  return render(
    <I18nextProvider i18n={i18n}>
      <RevisionHistoryItem {...BASE_PROPS} {...props} />
    </I18nextProvider>
  );
}

function hasConflictIcon(container: HTMLElement) {
  return Array.from(container.querySelectorAll("svg[data-eds-icon] path")).some(
    (p) => (p.getAttribute("d") ?? "").startsWith(CONFLICT_ICON_PATH_PREFIX)
  );
}

describe("RevisionHistoryItem — conflict pair", () => {
  it("does not render the conflict icon for a normal revision", () => {
    const { container } = renderItem({ isConflicting: false });

    expect(hasConflictIcon(container)).toBe(false);
    expect(screen.getByText(METADATA.title)).toBeTruthy();
  });

  it("renders the conflict icon when isConflicting is true", () => {
    const { container } = renderItem({ isConflicting: true });

    expect(hasConflictIcon(container)).toBe(true);
    expect(screen.getByText(METADATA.title)).toBeTruthy();
  });

  it("changes the title styling when conflicting (warning color branch)", () => {
    // EDS <Text> bakes `color` into an opaque vanilla-extract class, so assert
    // behaviorally: the conflicting title carries a different class than the
    // normal one — i.e. isConflicting drives the color="warning" branch.
    const normal = renderItem({ isConflicting: false });
    const normalClass = normal.getByText(METADATA.title).className;
    normal.unmount();

    const conflicting = renderItem({ isConflicting: true });
    const conflictingClass = conflicting.getByText(METADATA.title).className;

    expect(conflictingClass).not.toBe(normalClass);
  });

  it("exposes a resolved (non-empty, non-key) conflict tooltip string", () => {
    // Guards against a missing translation key: the tooltip has real content.
    const tooltip = i18n.t("revisions.conflictTooltip");
    expect(tooltip).toBeTruthy();
    expect(tooltip).not.toBe("revisions.conflictTooltip");
  });
});

describe("RevisionHistoryItem — description markdown", () => {
  function renderMessage(message: string) {
    return renderItem({ isSelected: true, metadata: { ...METADATA, message } });
  }

  it("shows file details for a selected revision without a description", () => {
    renderItem({ isSelected: true, details: <span>ship.ts</span> });

    expect(screen.getByText("ship.ts")).toBeTruthy();
    expect(screen.queryByTestId("revision-description")).toBeNull();
  });

  it("renders GFM strikethrough as <del>, not raw tildes", () => {
    const { container } = renderMessage("keep ~~dropped~~ text");

    expect(container.querySelector("del")?.textContent).toBe("dropped");
    expect(container.textContent).not.toContain("~~");
  });

  // Styling comes from markdownContentStyle's `& blockquote` rule; source files
  // compile without the emotion JSX runtime under vitest, so only structure is
  // observable here.
  it("renders a block quote as a <blockquote>", () => {
    const { container } = renderMessage("> quoted line");

    const quote = container.querySelector("blockquote");
    expect(quote?.textContent?.trim()).toBe("quoted line");
  });

  it("still escapes raw HTML", () => {
    const { container } = renderMessage("<b>bold</b> <img src=x onerror=1>");

    expect(container.querySelector("b")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
  });

  // Only a well-formed `crowd://<address>` is ever fetched (through main); a
  // malformed one or any other URL must never trigger a network request.
  it.each([
    ["crowd://abc123", "diagram"],
    ["https://example.com/tracker.png", "diagram"],
  ])("shows an alt-text placeholder instead of loading %s", (src, alt) => {
    const { container } = renderMessage(`![${alt}](${src})`);

    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByRole("img", { name: alt })).toBeTruthy();
  });

  it("labels an image placeholder generically when alt text is empty", () => {
    const { container } = renderMessage("![](crowd://abc123)");

    expect(container.querySelector("img")).toBeNull();
    expect(
      screen.getByRole("img", { name: i18n.t("revisions.descriptionImage") })
    ).toBeTruthy();
  });
});

describe("RevisionHistoryItem — description links and layout", () => {
  function renderMessage(message: string) {
    return renderItem({ isSelected: true, metadata: { ...METADATA, message } });
  }

  // fireEvent returns false when a handler called preventDefault.
  const clickNavigates = (link: HTMLElement) => fireEvent.click(link);

  // Only absolute http(s) links stay links; anything else renders as its text,
  // so there is no anchor to navigate with.
  const expectPlainText = (text: string) => {
    expect(screen.getByText(text, { exact: false }).closest("a")).toBeNull();
  };

  it("renders a #fragment link as text, leaving the route alone", () => {
    window.location.hash = "#/revisions";
    renderMessage("[jump](#setup)");

    expect(screen.queryByRole("link", { name: "jump" })).toBeNull();
    expectPlainText("jump");
    expect(window.location.hash).toBe("#/revisions");
  });

  it("renders an autolinked email address as text", () => {
    renderMessage("mail someone@example.com today");

    expect(
      screen.queryByRole("link", { name: "someone@example.com" })
    ).toBeNull();
    expectPlainText("someone@example.com");
  });

  it("renders relative and file links as text", () => {
    renderMessage("[doc](docs/readme.md) and [local](file:///etc/passwd)");

    expect(screen.queryByRole("link", { name: "doc" })).toBeNull();
    expectPlainText("doc");
    expectPlainText("local");
  });

  it("leaves an https autolink to the external-link path", () => {
    renderMessage("see https://example.com/page now");

    const link = screen.getByRole("link", { name: "https://example.com/page" });

    expect(link.getAttribute("href")).toBe("https://example.com/page");
    // Not prevented: main's will-navigate handler opens it externally.
    expect(clickNavigates(link)).toBe(true);
  });

  // Emotion styles from source files aren't applied under vitest, so only the
  // scroll wrapper's presence is observable here.
  it("wraps the description in its horizontal-scroll container", () => {
    renderMessage("| a | b |\n| - | - |\n| 1 | 2 |");

    const wrapper = screen.getByTestId("revision-description");
    expect(wrapper.querySelector("table")).not.toBeNull();
  });
});

describe("RevisionHistoryItem — CR description images", () => {
  const ADDRESS = `${"a".repeat(64)}-${"b".repeat(32)}`;
  const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  let getImage: ReturnType<typeof vi.fn>;
  let objectUrlCount = 0;

  beforeEach(() => {
    clearDescriptionImageCache();
    store.loadedRepositoryId = REPO_A;
    getImage = vi.fn(async () => ({
      ok: true,
      mimeType: "image/png",
      bytes: PNG,
      repositoryId: store.loadedRepositoryId,
    }));
    (window as unknown as { api: unknown }).api = {
      getRevisionDescriptionImage: getImage,
    };
    objectUrlCount = 0;
    URL.createObjectURL = vi.fn(() => `blob:image-${++objectUrlCount}`);
    URL.revokeObjectURL = vi.fn();
  });

  function renderMessage(message: string) {
    return renderItem({ isSelected: true, metadata: { ...METADATA, message } });
  }

  // The placeholder also has role img, so wait for the real <img> element.
  const findLoadedImage = (name: string) =>
    waitFor(() => {
      const image = screen
        .getAllByRole("img", { name })
        .find((element) => element.tagName === "IMG");
      expect(image).toBeDefined();
      return image as HTMLElement;
    });

  it("renders a crowd:// image as an <img> with a blob: src once main returns it", async () => {
    renderMessage(`![diagram](crowd://${ADDRESS})`);

    const image = await findLoadedImage("diagram");
    expect(image.getAttribute("src")).toBe("blob:image-1");
    expect(getImage).toHaveBeenCalledWith(ADDRESS);
  });

  it("keeps the alt-text placeholder while loading and when main refuses", async () => {
    getImage.mockResolvedValue({ ok: false, reason: "not-found" });
    const { container } = renderMessage(`![diagram](crowd://${ADDRESS})`);

    await waitFor(() => expect(getImage).toHaveBeenCalled());
    await Promise.resolve();
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByRole("img", { name: "diagram" })).toBeTruthy();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it("keeps the placeholder when the IPC itself rejects", async () => {
    getImage.mockRejectedValue(new Error("handler gone"));
    const { container } = renderMessage(`![diagram](crowd://${ADDRESS})`);

    await waitFor(() => expect(getImage).toHaveBeenCalled());
    await Promise.resolve();
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByRole("img", { name: "diagram" })).toBeTruthy();
  });

  it.each([
    ["https", "https://example.com/tracker.png"],
    ["data", "data:image/png;base64,iVBORw0KGgo="],
    ["relative", "images/diagram.png"],
    ["malformed scheme path", "crowd://../etc/passwd"],
  ])("never requests a %s image", async (_kind, src) => {
    const { container } = renderMessage(`![diagram](${src})`);

    await Promise.resolve();
    expect(getImage).not.toHaveBeenCalled();
    expect(container.querySelector("img")).toBeNull();
  });

  it("revokes the object URL on unmount", async () => {
    const { unmount } = renderMessage(`![diagram](crowd://${ADDRESS})`);
    await findLoadedImage("diagram");

    unmount();

    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:image-1");
  });

  it("requests the same address from main only once", async () => {
    renderMessage(`![one](crowd://${ADDRESS}) and ![two](crowd://${ADDRESS})`);
    await findLoadedImage("one");
    await findLoadedImage("two");

    renderMessage(`![three](crowd://${ADDRESS})`);
    await findLoadedImage("three");

    expect(getImage).toHaveBeenCalledTimes(1);
  });

  it("requests the image again for another repository instead of reusing A's", async () => {
    const first = renderMessage(`![diagram](crowd://${ADDRESS})`);
    expect((await findLoadedImage("diagram")).getAttribute("src")).toBe(
      "blob:image-1"
    );
    first.unmount();

    store.loadedRepositoryId = REPO_B;
    renderMessage(`![diagram](crowd://${ADDRESS})`);

    expect((await findLoadedImage("diagram")).getAttribute("src")).toBe(
      "blob:image-2"
    );
    expect(getImage).toHaveBeenCalledTimes(2);
  });

  it("requests nothing while no repository is loaded", async () => {
    store.loadedRepositoryId = undefined;
    const { container } = renderMessage(`![diagram](crowd://${ADDRESS})`);

    await Promise.resolve();
    expect(getImage).not.toHaveBeenCalled();
    expect(container.querySelector("img")).toBeNull();
  });
});

describe("RevisionHistoryItem — unresolved author label", () => {
  // METADATA has empty authorship ids, so the username is always unresolved.
  it("shows 'Unknown User' for a repo with a remote", () => {
    renderItem({ isLocalOnly: false });
    expect(screen.getByText(`[${i18n.t("unknown.user")}]`)).toBeTruthy();
  });

  it("shows 'You' for a local-only repo (no remote identity to resolve)", () => {
    renderItem({ isLocalOnly: true });
    expect(screen.getByText(i18n.t("current.user"))).toBeTruthy();
    expect(screen.queryByText(`[${i18n.t("unknown.user")}]`)).toBeNull();
  });

  it("shows 'You' for a local-only author matching the repo identity", () => {
    renderItem({
      isLocalOnly: true,
      localIdentity: "local",
      metadata: { ...METADATA, "committed-by": "local" },
    });
    expect(screen.getByText(i18n.t("current.user"))).toBeTruthy();
  });

  // A copied local-only repo keeps its original author's identity.
  it("shows a foreign local-only author verbatim, not 'You'", () => {
    renderItem({
      isLocalOnly: true,
      localIdentity: "local",
      metadata: { ...METADATA, "committed-by": "Alice" },
    });
    expect(screen.getByText("Alice")).toBeTruthy();
    expect(screen.queryByText(i18n.t("current.user"))).toBeNull();
  });

  it("shows the resolved username once the author id resolves (authless server seeds the signed-in user)", () => {
    renderItem({
      isLocalOnly: false,
      metadata: { ...METADATA, "committed-by-username": "jane.doe" },
    });
    expect(screen.getByText("jane.doe")).toBeTruthy();
    expect(screen.queryByText(`[${i18n.t("unknown.user")}]`)).toBeNull();
  });
});
