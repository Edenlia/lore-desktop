// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import { createReducer } from "@reduxjs/toolkit";
import { classifyServerCheck } from "@renderer/utils/classifyServerCheck";

import { loreCheckRepositoryServer } from "../actions/loreCheckRepositoryServer";
import { loreLoadRepository } from "../actions/loreLoadRepository";
import { repositoryRouteExited } from "../actions/repositoryRouteExited";

type Connection = {
  path?: string;
  url?: string | null;
  request?: string;
  result?: "connected" | "problem";
};
const empty: Connection = {};
const verdict = (outcome: string) =>
  outcome === "reachable" || outcome === "authless" ? "connected" : "problem";

// Session only. A local status read never contacted the server, and cannot
// invalidate the last network result.
export const repositoryConnectionReducer = createReducer<Connection>(
  empty,
  (builder) => {
    builder
      .addCase(repositoryRouteExited, () => empty)
      .addCase(loreLoadRepository.fulfilled, (state, action) => {
        if (action.meta.arg.activate === false) return;
        const {
          repositoryPath: path,
          serverUrl: url,
          isLocalOnly,
          statusRevision,
          isAuthless,
        } = action.payload;
        if (isLocalOnly || !url) return empty;
        if (
          action.meta.arg.localStatus ||
          statusRevision?.remoteAvailable === undefined
        ) {
          if (path !== state.path || url !== state.url) return { path, url };
          return;
        }
        return {
          path,
          url,
          result: verdict(
            classifyServerCheck({
              remote: statusRevision,
              isAuthless: !!isAuthless,
              notLoggedInLog: false,
            })
          ),
        };
      })
      .addCase(loreCheckRepositoryServer.pending, (state, action) => {
        if (state.path === action.meta.arg.path)
          state.request = action.meta.requestId;
      })
      .addCase(loreCheckRepositoryServer.fulfilled, (state, action) => {
        if (state.request !== action.meta.requestId) return;
        delete state.request;
        if (action.payload.outcome !== "refused")
          state.result = verdict(action.payload.outcome);
      })
      .addCase(loreCheckRepositoryServer.rejected, (state, action) => {
        if (state.request !== action.meta.requestId) return;
        delete state.request;
        if (!action.meta.aborted) state.result = "problem";
      });
  }
);
