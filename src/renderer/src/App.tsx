// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import "@epicgames/epic-typeface-inter";
import "@epicgames/epic-typeface-recursive";
import config from "@shared/config";
import { Route, Routes } from "react-router-dom";

import { FilesTreeFileConnected } from "./components/connected/FilesTreeFileConnected";
import { NewBranchFormConnected } from "./components/connected/NewBranchFormConnected";
import { PluginPageRoute } from "./components/plugins/PluginPageRoute";
import { RepositoriesLayout } from "./layouts/RepositoriesLayout";
import { RepositoryRouteLayout } from "./layouts/RepositoryRouteLayout";
import { LandingPage } from "./pages/LandingPage";
import { LoginPage } from "./pages/LoginPage";
import { NotFoundPage } from "./pages/NotFoundPage";
import { RepositoriesPage } from "./pages/RepositoriesPage";
import { RepositoryBranchesPage } from "./pages/RepositoryBranchesPage";
import { RepositoryConflictsPage } from "./pages/RepositoryConflictsPage";
import { RepositoryFilesBrowserPage } from "./pages/RepositoryFilesBrowserPage";
import { RepositoryRevisionsPage } from "./pages/RepositoryRevisionsPage";
import { RepositorySubmitFlowPage } from "./pages/RepositorySubmitFlowPage";
import { useAppSelector } from "./state/hooks";
import { getRelativePath } from "./utils/urlHelpers";

export const App = () => {
  const storeInitialized = useAppSelector(
    (state) => state.global.storeInitialized
  );

  if (!storeInitialized) {
    return null;
  }

  return (
    <>
      <Routes>
        <Route path={config.paths.frontend.root} element={<LoginPage />} />
        <Route
          path={config.paths.frontend.repository}
          element={<RepositoryRouteLayout />}
        >
          <Route element={<RepositoryFilesBrowserPage />}>
            <Route
              path={getRelativePath(
                config.paths.frontend.repositoryFilesBrowser,
                config.paths.frontend.repository
              )}
              element={<FilesTreeFileConnected />}
            />
            <Route
              path={getRelativePath(
                config.paths.frontend.repositorySubmitFlow,
                config.paths.frontend.repository
              )}
              element={<RepositorySubmitFlowPage />}
            />
            <Route
              path={getRelativePath(
                config.paths.frontend.repositoryRevisions,
                config.paths.frontend.repository
              )}
              element={<RepositoryRevisionsPage />}
            />
          </Route>
          <Route
            path={getRelativePath(
              config.paths.frontend.repositoryConflicts,
              config.paths.frontend.repository
            )}
            element={<RepositoryConflictsPage />}
          />
          <Route
            path={getRelativePath(
              config.paths.frontend.repositoryBranches,
              config.paths.frontend.repository
            )}
            element={<RepositoryBranchesPage />}
          >
            <Route
              path={config.paths.frontend.createBranch}
              element={<NewBranchFormConnected />}
            />
          </Route>
          <Route
            path={getRelativePath(
              config.paths.frontend.repositoryPluginPage,
              config.paths.frontend.repository
            )}
            element={<PluginPageRoute />}
          />
        </Route>
        <Route
          path={config.paths.frontend.notFound}
          element={<NotFoundPage />}
        />
        <Route path={config.paths.frontend.login} element={<LoginPage />} />
        <Route path={config.paths.frontend.landing} element={<LandingPage />} />
        <Route
          path={config.paths.frontend.repositories}
          element={<RepositoriesLayout />}
        >
          <Route
            path={getRelativePath(
              config.paths.frontend.repositoriesLocal,
              config.paths.frontend.repositories
            )}
            element={<RepositoriesPage />}
          />
          <Route
            path={getRelativePath(
              config.paths.frontend.repositoriesLocalOrg,
              config.paths.frontend.repositories
            )}
            element={<RepositoriesPage />}
          />
          <Route
            path={getRelativePath(
              config.paths.frontend.repositoriesRemoteBase,
              config.paths.frontend.repositories
            )}
            element={<RepositoriesPage />}
          />
          <Route
            path={getRelativePath(
              config.paths.frontend.repositoriesRemote,
              config.paths.frontend.repositories
            )}
            element={<RepositoriesPage />}
          />
        </Route>
        <Route path="*" element={<NotFoundPage />} />
      </Routes>
    </>
  );
};
