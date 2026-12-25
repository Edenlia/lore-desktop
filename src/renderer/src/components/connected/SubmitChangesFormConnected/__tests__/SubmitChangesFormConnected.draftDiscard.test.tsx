// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Draft lifecycle against the real react-hook-form (mocking it wholesale
// would assert against the mock's behavior): pending typing must be flushed
// on unmount and submit, but never resurrected after an external clear
// (cancel, commit, branch switch).
//
// @vitest-environment jsdom

import { configureStore } from "@reduxjs/toolkit";
import { loreBranchSwitch } from "@renderer/state/actions/loreBranchSwitch";
import { loreLoadRepository } from "@renderer/state/actions/loreLoadRepository";
import { loreRevisionCommit } from "@renderer/state/actions/loreRevisionCommit";
import repositoriesReducer from "@renderer/state/slices/repositoriesSlice";
import submitFlowReducer, {
  setCommitDraft,
} from "@renderer/state/slices/submitFlowSlice";
import { fireEvent, render, screen } from "@testing-library/react";
import { act } from "react";
import { Provider } from "react-redux";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { UnknownAction } from "@reduxjs/toolkit";
import type { SliceRepository } from "@renderer/state/slices/repositoriesSlice";
import type { ReactNode } from "react";

// Capture the blocker registered via history.block so the test can invoke it.
let historyBlocker:
  | ((tx: {
      location: { pathname: string; state?: string };
      retry: () => void;
    }) => void)
  | null = null;

vi.mock("@renderer/state/store", () => ({
  history: {
    block: (blocker: typeof historyBlocker) => {
      historyBlocker = blocker;
      return () => {
        historyBlocker = null;
      };
    },
  },
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock("../../CancelFlowButtonConnected", () => ({
  CancelFlowButtonConnected: () => null,
}));

vi.mock("../../SubmitFlowStatusConnected", () => ({
  SubmitFlowStatusConnected: () => null,
}));

// Thin controlled input so real react-hook-form drives the form state; the
// real TextField's internals are irrelevant here.
vi.mock("@epicgames/eds-react", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  TextField: ({
    value,
    onChange,
    onBlur,
    label,
    error,
  }: {
    value?: string;
    onChange?: (e: unknown) => void;
    onBlur?: () => void;
    label?: ReactNode;
    error?: ReactNode;
  }) => (
    <>
      <input
        aria-label={String(label)}
        value={value ?? ""}
        onChange={onChange}
        onBlur={onBlur}
      />
      {error ? <span role="alert">{error}</span> : null}
    </>
  ),
}));

// Returns a thunk that resolves immediately with CONFIRM so the navigation
// guard's async confirm path completes synchronously within act().
vi.mock("@renderer/state/actions/confirmationDialog", () => ({
  ConfirmationDialogResponse: { CONFIRM: "confirm", CANCEL: "cancel" },
  confirmationDialog: () => () => {
    const result = Promise.resolve({ response: "confirm" });
    return Object.assign(result, {
      unwrap: () => Promise.resolve({ response: "confirm" }),
    });
  },
}));

vi.mock("redux-first-history", () => ({
  push: (url: string) => ({
    type: "@@router/CALL_HISTORY_METHOD",
    payload: { method: "push", args: [url] },
  }),
}));

const { SubmitChangesFormConnected } =
  await import("../SubmitChangesFormConnected");

const REPO_PATH = "/repos/draft-discard";
const REPO_ID = "repo-draft-discard";

const makeFile = (path: string, flagStaged = 1) =>
  ({
    path,
    size: 10,
    action: 2,
    type: 1,
    flagStaged,
    flagMerged: 0,
    flagConflict: 0,
    flagConflictUnresolved: 0,
    flagConflictAutomerged: 0,
    flagConflictMine: 0,
    flagConflictTheirs: 0,
    flagDirty: 1,
    fromPath: "",
  }) as unknown as SliceRepository["statusFiles"][number];

const statusRead = (statusFiles: SliceRepository["statusFiles"]) =>
  loreLoadRepository.fulfilled(
    {
      id: REPO_ID,
      repositoryPath: REPO_PATH,
      repositoryName: "draft-discard",
      statusRevision: {
        repository: REPO_ID,
        branch: "b1",
        branchName: "main",
        revision: "rev-1",
        revisionNumber: 1,
        revisionLocal: "rev-1",
        revisionLocalNumber: 1,
      },
      statusFiles,
      ignoredPaths: [],
      orgName: null,
      serverUrl: null,
    } as unknown as SliceRepository,
    "req",
    { path: REPO_PATH }
  );

let recorded: UnknownAction[] = [];

const makeStore = () =>
  configureStore({
    reducer: {
      repositories: repositoriesReducer,
      submitFlow: submitFlowReducer,
      revisions: () => ({ isCommitting: false }),
      router: () => ({ location: { pathname: "/submit/files" } }),
    },
    middleware: (getDefault) =>
      getDefault({ serializableCheck: false, immutableCheck: false }).concat(
        () => (next) => (action) => {
          recorded.push(action as UnknownAction);
          return next(action);
        }
      ),
  });

const setCommitDraftActions = () =>
  recorded.filter((a) => a.type === "submitFlow/setCommitDraft");

const clearCommitDraftActions = () =>
  recorded.filter((a) => a.type === "submitFlow/clearCommitDraft");

const summaryInput = () => screen.getByLabelText("summary") as HTMLInputElement;
const descriptionInput = () =>
  screen.getByLabelText("description") as HTMLInputElement;

const typeSummary = (text: string) => {
  fireEvent.change(summaryInput(), { target: { value: text } });
};

const renderForm = (store: ReturnType<typeof makeStore>) =>
  render(
    <Provider store={store}>
      <SubmitChangesFormConnected />
    </Provider>
  );

const makeLoadedStore = () => {
  const store = makeStore();
  act(() => {
    store.dispatch(statusRead([makeFile("src/a.ts")]));
  });
  return store;
};

describe("SubmitChangesFormConnected draft lifecycle", () => {
  beforeEach(() => {
    recorded = [];
    historyBlocker = null;
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("flushes the pending draft on normal unmount (baseline)", () => {
    const store = makeLoadedStore();
    const { unmount } = renderForm(store);
    recorded = [];

    act(() => {
      typeSummary("my draft");
    });

    // Unmount before the 500ms timer fires
    unmount();

    expect(setCommitDraftActions()).toHaveLength(1);
    expect(setCommitDraftActions()[0]).toMatchObject({
      payload: { repositoryId: REPO_ID, summary: "my draft", description: "" },
    });
  });

  it("persists the draft when the debounce timer fires", () => {
    const store = makeLoadedStore();
    renderForm(store);
    recorded = [];

    act(() => {
      typeSummary("typed draft");
      vi.advanceTimersByTime(600);
    });

    expect(setCommitDraftActions()).toHaveLength(1);
    expect(store.getState().submitFlow.commitDraft[REPO_ID]).toEqual({
      summary: "typed draft",
      description: "",
    });
  });

  // onSubmit must flush the pending debounce before dispatching the commit —
  // otherwise the typed text is absent from Redux when the commit reads it.
  it("flushes the pending draft on submit, before the commit dispatch", async () => {
    const store = makeLoadedStore();
    const { container } = renderForm(store);
    recorded = [];

    act(() => {
      typeSummary("submit draft");
    });

    // Submit before the 500ms debounce fires.
    await act(async () => {
      fireEvent.submit(container.querySelector("form")!);
      await vi.runAllTimersAsync();
    });

    const flushIndex = recorded.findIndex(
      (a) => a.type === "submitFlow/setCommitDraft"
    );
    const commitIndex = recorded.findIndex(
      (a) => a.type === "lore/revisionCommit/pending"
    );
    expect(flushIndex).toBeGreaterThanOrEqual(0);
    expect(recorded[flushIndex]).toMatchObject({
      payload: {
        repositoryId: REPO_ID,
        summary: "submit draft",
        description: "",
      },
    });
    expect(commitIndex).toBeGreaterThan(flushIndex);
  });

  it("seeds the form from a persisted draft at mount", () => {
    const store = makeLoadedStore();
    act(() => {
      store.dispatch(
        setCommitDraft({
          repositoryId: REPO_ID,
          summary: "restored",
          description: "from redux",
        })
      );
    });

    renderForm(store);

    expect(summaryInput().value).toBe("restored");
    expect(descriptionInput().value).toBe("from redux");
  });

  it.each(["files-browser/tree/main/a.ts", "revisions"])(
    "keeps the draft while visiting %s",
    async (page) => {
      const store = makeLoadedStore();
      const { unmount } = renderForm(store);
      recorded = [];
      act(() => typeSummary("still editing"));
      const retry = vi.fn();
      await act(async () => {
        historyBlocker!({
          location: { pathname: "/repository/" + REPO_ID + "/" + page },
          retry,
        });
        await vi.runAllTimersAsync();
      });
      expect(retry).toHaveBeenCalledOnce();
      unmount();
      expect(clearCommitDraftActions()).toHaveLength(0);
      expect(store.getState().submitFlow.commitDraft[REPO_ID]?.summary).toBe(
        "still editing"
      );
    }
  );

  it("does NOT resurrect the draft when cancel discards the pending debounce before unmount", async () => {
    const store = makeLoadedStore();
    const { unmount } = renderForm(store);
    recorded = [];

    act(() => {
      typeSummary("doomed draft");
    });

    // Simulate the cancel path: the navigation guard fires, the user confirms,
    // which calls discardPendingDraft() then clearCommitDraft.
    expect(historyBlocker).not.toBeNull();
    await act(async () => {
      historyBlocker!({
        location: {
          pathname: "/repository/" + REPO_ID + "/files-browser/tree/main",
          state: "cancel-commit",
        },
        retry: vi.fn(),
      });
      await vi.runAllTimersAsync();
    });

    expect(clearCommitDraftActions().length).toBeGreaterThanOrEqual(1);
    recorded = [];

    unmount();

    expect(setCommitDraftActions()).toHaveLength(0);
  });

  // loreBranchSwitch.fulfilled clears the Redux draft, but the form and
  // pendingDraftRef survive it — without the epoch effect, the unmount flush
  // and still-armed debounce timer resurrect the old branch's typing.
  it("does NOT resurrect the draft after a branch switch clears it", () => {
    const store = makeLoadedStore();
    const { unmount } = renderForm(store);
    recorded = [];

    act(() => {
      typeSummary("old branch draft");
    });

    act(() => {
      store.dispatch(
        loreBranchSwitch.fulfilled(undefined, "req-switch", {
          repositoryPath: REPO_PATH,
          repositoryId: REPO_ID,
          branch: "other",
        })
      );
    });

    // The clear resets the visible fields too.
    expect(summaryInput().value).toBe("");

    recorded = [];
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(setCommitDraftActions()).toHaveLength(0);

    unmount();
    expect(setCommitDraftActions()).toHaveLength(0);
    expect(store.getState().submitFlow.commitDraft[REPO_ID]).toBeUndefined();
  });

  it("does NOT resurrect stale text when a commit clears the draft before the timer fires", () => {
    const store = makeLoadedStore();
    const { unmount } = renderForm(store);
    recorded = [];

    act(() => {
      typeSummary("stale text");
    });

    act(() => {
      store.dispatch(
        loreRevisionCommit.fulfilled(undefined, "req-1", {
          repositoryId: REPO_ID,
          repositoryPath: REPO_PATH,
          message: "committed",
        })
      );
    });

    recorded = [];
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(setCommitDraftActions()).toHaveLength(0);

    unmount();
    expect(setCommitDraftActions()).toHaveLength(0);
  });

  it("dispatches clearCommitDraft when both fields are cleared", () => {
    const store = makeLoadedStore();
    renderForm(store);

    act(() => {
      typeSummary("draft");
    });

    recorded = [];
    act(() => {
      typeSummary("");
    });

    expect(clearCommitDraftActions()).toHaveLength(1);
    expect(clearCommitDraftActions()[0]).toMatchObject({
      payload: { repositoryId: REPO_ID },
    });
    expect(setCommitDraftActions()).toHaveLength(0);
  });

  // A draft restored from Redux starts with no pending timer, so a clear
  // gated on typing-this-session would miss it and the deleted text would
  // reappear on the next visit.
  it("clears a persisted draft deleted without prior typing this session", () => {
    const store = makeLoadedStore();
    act(() => {
      store.dispatch(
        setCommitDraft({
          repositoryId: REPO_ID,
          summary: "old draft",
          description: "",
        })
      );
    });

    renderForm(store);
    expect(summaryInput().value).toBe("old draft");
    recorded = [];

    // Select-all + delete: the first form event this session is already empty.
    act(() => {
      typeSummary("");
    });

    expect(clearCommitDraftActions()).toHaveLength(1);
    expect(store.getState().submitFlow.commitDraft[REPO_ID]).toBeUndefined();
  });

  it("does not commit when the summary is only whitespace", async () => {
    const store = makeLoadedStore();
    const { container } = renderForm(store);
    recorded = [];

    act(() => {
      typeSummary("   ");
    });

    await act(async () => {
      fireEvent.submit(container.querySelector("form")!);
      await vi.runAllTimersAsync();
    });

    expect(screen.getByRole("alert").textContent).toBe(
      "submit.errors.summary.required"
    );
    expect(recorded.some((a) => a.type === "lore/revisionCommit/pending")).toBe(
      false
    );
  });

  it("does not persist a whitespace-only draft", () => {
    const store = makeLoadedStore();
    const { unmount } = renderForm(store);
    recorded = [];

    act(() => {
      typeSummary(" ");
      vi.advanceTimersByTime(600);
    });
    unmount();

    expect(setCommitDraftActions()).toHaveLength(0);
    expect(store.getState().submitFlow.commitDraft[REPO_ID]).toBeUndefined();
  });

  it("clears a persisted draft when its summary is replaced by whitespace", () => {
    const store = makeLoadedStore();
    act(() => {
      store.dispatch(
        setCommitDraft({
          repositoryId: REPO_ID,
          summary: "old draft",
          description: "",
        })
      );
    });

    const { unmount } = renderForm(store);
    act(() => {
      typeSummary(" ");
      vi.advanceTimersByTime(600);
    });
    expect(summaryInput().value).toBe(" ");
    unmount();

    expect(store.getState().submitFlow.commitDraft[REPO_ID]).toBeUndefined();
  });
});
