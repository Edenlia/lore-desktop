// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// @vitest-environment jsdom

import deepmerge from "@fastify/deepmerge";
import { combineReducers, configureStore } from "@reduxjs/toolkit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { hydrateState } from "./actions/hydrateState";
import { resetState } from "./actions/resetState";
import { restorePersistedState } from "./restorePersistedState";
import globalReducer, {
  initialState as globalInitialState,
} from "./slices/globalSlice";
import { stateLoader } from "./statePersistor";

import type { Middleware, UnknownAction } from "@reduxjs/toolkit";

const { logError } = vi.hoisted(() => ({ logError: vi.fn() }));

vi.mock("electron-log/renderer", () => ({
  default: { error: logError, debug: vi.fn() },
}));

// statePersistor imports the live store at module load; stateLoader never
// touches it.
vi.mock("./store", () => ({ store: {} }));

const originalApi = window.api;
const loadReduxState = vi.fn();
const backupReduxState = vi.fn();

beforeEach(() => {
  logError.mockReset();
  loadReduxState.mockReset();
  backupReduxState.mockReset().mockResolvedValue(undefined);
  window.api = {
    loadReduxState,
    backupReduxState,
  } as unknown as typeof window.api;
});

afterEach(() => {
  window.api = originalApi;
});

// Same hydrate/reset handling as store.ts's rootReducer, which cannot be
// imported without building the whole app store.
const combined = combineReducers({ global: globalReducer });
type TestState = ReturnType<typeof combined>;
const rootReducer = (
  state: TestState | undefined,
  action: UnknownAction
): TestState => {
  if (hydrateState.match(action)) {
    return deepmerge()(state, action.payload as object) as TestState;
  }
  if (resetState.match(action)) return combined(undefined, action);
  return combined(state, action);
};

const makeStore = (middleware: Middleware[] = []) =>
  configureStore({
    reducer: rootReducer,
    middleware: (getDefault) => getDefault().concat(middleware),
  });

describe("stateLoader on a corrupt persisted state", () => {
  it("rejects when main fails to read the stored row", async () => {
    loadReduxState.mockRejectedValue(
      new Error("Invalid redux state JSON in SQLite")
    );

    await expect(stateLoader()).rejects.toThrow("Invalid redux state JSON");
  });

  it("rejects when a migration throws on an unexpected shape", async () => {
    loadReduxState.mockResolvedValue({ repositories: { favorites: 42 } });

    await expect(stateLoader()).rejects.toThrow(TypeError);
  });
});

describe("restorePersistedState", () => {
  it("hydrates the loaded state without backing it up", async () => {
    const store = makeStore();

    await restorePersistedState(
      () => Promise.resolve({ global: { migrationVersion: 6 } } as never),
      store.dispatch
    );

    expect(store.getState().global.migrationVersion).toBe(6);
    expect(backupReduxState).not.toHaveBeenCalled();
    expect(logError).not.toHaveBeenCalled();
  });

  it("missing branchFilter rehydrates to default", async () => {
    const store = makeStore();

    await restorePersistedState(
      () => Promise.resolve({ global: { migrationVersion: 6 } } as never),
      store.dispatch
    );

    expect(store.getState().global.branchFilter).toEqual({
      local: true,
      remote: false,
      archived: false,
      remoteScope: "mine",
    });
  });

  it("backs up and keeps defaults when the real loader rejects", async () => {
    loadReduxState.mockResolvedValue({ repositories: { favorites: 42 } });
    const store = makeStore();

    await expect(
      restorePersistedState(stateLoader, store.dispatch)
    ).resolves.toBeUndefined();

    expect(store.getState().global).toEqual(globalInitialState);
    expect(backupReduxState).toHaveBeenCalledOnce();
    expect(logError).toHaveBeenCalledWith(
      expect.stringContaining("Could not restore saved state"),
      expect.any(TypeError)
    );
  });

  it("resets state a middleware rejected after the reducer merged it", async () => {
    const throwsAfterHydrate: Middleware = () => (next) => (action) => {
      const result = next(action);
      if (hydrateState.match(action)) throw new Error("middleware failed");
      return result;
    };
    const store = makeStore([throwsAfterHydrate]);

    await restorePersistedState(
      () => Promise.resolve({ global: { migrationVersion: 99 } } as never),
      store.dispatch
    );

    expect(store.getState().global).toEqual(globalInitialState);
    expect(backupReduxState).toHaveBeenCalledOnce();
  });

  it("still resolves with defaults when a middleware throws on the reset", async () => {
    const throwsOnReset: Middleware = () => (next) => (action) => {
      const result = next(action);
      if (resetState.match(action)) throw new Error("reset middleware failed");
      return result;
    };
    const store = makeStore([throwsOnReset]);

    await expect(
      restorePersistedState(
        () => Promise.reject(new Error("load failed")),
        store.dispatch
      )
    ).resolves.toBeUndefined();
    expect(store.getState().global).toEqual(globalInitialState);
    expect(logError).toHaveBeenCalledWith(
      expect.stringContaining("failed on the state reset"),
      expect.objectContaining({ message: "reset middleware failed" })
    );
  });

  it("still resolves when the backup itself fails", async () => {
    backupReduxState.mockRejectedValue(new Error("disk full"));

    await expect(
      restorePersistedState(
        () => Promise.reject(new Error("load failed")),
        makeStore().dispatch
      )
    ).resolves.toBeUndefined();
    expect(logError).toHaveBeenCalledWith(
      expect.stringContaining("Could not back up saved state"),
      expect.objectContaining({ message: "disk full" })
    );
  });
});
