// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

export function repositoryEndpoint(value: unknown): string | null {
  if (
    typeof value !== "string" ||
    !/^(?:lores?|grpcs?):\/\/(?:[a-z0-9._-]+|\[[a-f0-9:]+\])(?::\d{1,5})?\/?$/i.test(
      value
    )
  )
    return null;
  try {
    const url = new URL(value);
    if (
      !url.hostname ||
      url.port === "0" ||
      (url.hostname.toLowerCase() === "localhost" && !url.port)
    )
      return null;
    return value.replace(/\/$/, "");
  } catch {
    return null;
  }
}
