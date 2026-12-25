// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

import { createContext } from "react";

export const HistoryPanel = createContext<{
  panel: HTMLElement | null;
  query: string;
} | null>(null);
