// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-FileCopyrightText: 2026 Edenlia
// SPDX-License-Identifier: MIT

// The plugin's own tsconfig.json is authoritative: it is what the author's
// editor and `tsc` already use, so build has to agree with it rather than
// impose options of its own (only noEmit is forced, so checking never writes).
// The compiler is resolved from the plugin first so the check runs on the
// author's TypeScript version, and only ever through createRequire —
// typescript is a devDependency of this SDK and must stay out of its runtime
// dependency graph.

import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import { CliCommandError } from "./args";

// Namespace form rather than `typeof import("typescript")`: eslint's
// consistent-type-imports forbids import() type annotations repo-wide.
import type * as TypeScriptApi from "typescript";

const MISSING_TYPESCRIPT =
  "typescript is not installed; lore-plugin build needs it to type-check. " +
  "Add it as a devDependency (pnpm add -D typescript) or pass --no-typecheck.";

// Paired with the typeof each member must have, so a gap can be named rather
// than reported as a blanket "wrong TypeScript".
const REQUIRED_COMPILER_API = [
  ["getParsedCommandLineOfConfigFile", "function"],
  ["getConfigFileParsingDiagnostics", "function"],
  ["createProgram", "function"],
  ["getPreEmitDiagnostics", "function"],
  ["formatDiagnostics", "function"],
  ["formatDiagnosticsWithColorAndContext", "function"],
  ["sys", "object"],
  ["DiagnosticCategory", "object"],
] as const;

export function resolveTypeScript(
  searchDirs: readonly string[]
): string | null {
  for (const dir of searchDirs) {
    try {
      const requireFrom = createRequire(path.join(dir, "package.json"));
      return requireFrom.resolve("typescript");
    } catch {
      // Not installed for this directory; a later one may still have it.
    }
  }

  return null;
}

// TypeScript 7 publishes exports["."] as lib/version.cjs, so an author who
// installs the current default resolves a module holding a version string and
// no compiler API at all. Checked before first use: otherwise the resolve
// succeeds and the first API call dies as a raw TypeError with a stack trace,
// which skips the shell's CliCommandError rendering and never mentions the
// --no-typecheck way out.
function assertCompilerApi(
  ts: unknown,
  tsPath: string
): asserts ts is typeof TypeScriptApi {
  const compilerModule: Record<string, unknown> =
    typeof ts === "object" && ts !== null
      ? (ts as Record<string, unknown>)
      : {};

  const missing = REQUIRED_COMPILER_API.filter(([name, kind]) => {
    const member = compilerModule[name];
    return member === null || typeof member !== kind;
  }).map(([name]) => name);

  if (missing.length === 0) return;

  const reported = compilerModule.version;
  const version = typeof reported === "string" ? reported : "unknown";

  throw new CliCommandError(
    `The typescript resolved at ${tsPath} (version ${version}) does not ` +
      "expose the compiler API lore-plugin build type-checks with; " +
      `missing: ${missing.join(", ")}. The type check requires ` +
      "TypeScript 5.x; install it (pnpm add -D typescript@5) or pass " +
      "--no-typecheck to skip the check."
  );
}

// Only the error category fails the build; suggestions and messages (the
// "consider using" hints an editor shows) are not the bundler's business.
function errorsOnly(
  ts: typeof TypeScriptApi,
  diagnostics: readonly TypeScriptApi.Diagnostic[]
): TypeScriptApi.Diagnostic[] {
  return diagnostics.filter(
    (diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error
  );
}

function formatHost(
  ts: typeof TypeScriptApi,
  pluginDir: string
): TypeScriptApi.FormatDiagnosticsHost {
  return {
    getCurrentDirectory: () => pluginDir,
    getCanonicalFileName: ts.sys.useCaseSensitiveFileNames
      ? (fileName) => fileName
      : (fileName) => fileName.toLowerCase(),
    getNewLine: () => ts.sys.newLine,
  };
}

// Printed through console.error so diagnostics land on stderr next to the rest
// of the CLI's failure output. Colour and source context only when stderr is a
// terminal; piped or captured output stays plain, like tsc's own.
function reportDiagnostics(
  ts: typeof TypeScriptApi,
  diagnostics: readonly TypeScriptApi.Diagnostic[],
  pluginDir: string
): void {
  const host = formatHost(ts, pluginDir);

  console.error(
    process.stderr.isTTY
      ? ts.formatDiagnosticsWithColorAndContext(diagnostics, host)
      : ts.formatDiagnostics(diagnostics, host)
  );
}

function loadConfig(
  ts: typeof TypeScriptApi,
  configPath: string,
  pluginDir: string
): TypeScriptApi.ParsedCommandLine {
  const unrecoverable: TypeScriptApi.Diagnostic[] = [];

  const parsed = ts.getParsedCommandLineOfConfigFile(
    // TypeScript compares the input name with its slash-normalized name when attaching JSON diagnostics.
    configPath.split(path.sep).join("/"),
    { noEmit: true },
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
        unrecoverable.push(diagnostic);
      },
    }
  );

  // JSON syntax errors stay on the config source file, not in `errors`;
  // getConfigFileParsingDiagnostics joins both. Without it a broken tsconfig
  // would be checked as whatever survived the recovering parse, `include`
  // silently dropped.
  const errors = errorsOnly(ts, [
    ...unrecoverable,
    ...(parsed === undefined ? [] : ts.getConfigFileParsingDiagnostics(parsed)),
  ]);

  if (parsed === undefined || errors.length > 0) {
    if (errors.length > 0) reportDiagnostics(ts, errors, pluginDir);

    throw new CliCommandError(
      `Reading ${configPath} failed with ${errors.length} error(s). ` +
        "Fix them or pass --no-typecheck."
    );
  }

  return parsed;
}

export function typeCheck(
  pluginDir: string,
  searchDirs: readonly string[]
): void {
  const tsPath = resolveTypeScript(searchDirs);

  if (tsPath === null) {
    throw new CliCommandError(MISSING_TYPESCRIPT);
  }

  const loaded: unknown = createRequire(tsPath)(tsPath);

  assertCompilerApi(loaded, tsPath);

  const ts = loaded;

  const configPath = path.join(pluginDir, "tsconfig.json");

  if (!existsSync(configPath)) {
    throw new CliCommandError(
      `No tsconfig.json at ${configPath}; lore-plugin build type-checks ` +
        "against it. Add one or pass --no-typecheck."
    );
  }

  const parsed = loadConfig(ts, configPath, pluginDir);

  // optionsToExtend already wins over the file today, but the check must
  // never emit even if that precedence changes. Mutated rather than spread:
  // the non-enumerable `configFile` is what gives option diagnostics their
  // tsconfig.json location.
  parsed.options.noEmit = true;

  const program = ts.createProgram({
    rootNames: parsed.fileNames,
    options: parsed.options,
  });

  const diagnostics = errorsOnly(ts, ts.getPreEmitDiagnostics(program));

  if (diagnostics.length > 0) {
    reportDiagnostics(ts, diagnostics, pluginDir);

    throw new CliCommandError(
      `Type check failed with ${diagnostics.length} error(s). ` +
        "Fix them or pass --no-typecheck to bundle anyway."
    );
  }
}
