// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { lore } from "@lore-vcs/sdk";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import {
  LORE_COMMAND_NAMES,
  describeLoreCall,
  isLoreCommandName,
} from "../lore-allowlist";

import type { Expression, Node, PropertyName } from "typescript";

const RENDERER_SRC = path.resolve(__dirname, "../../renderer/src");

function rendererSourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return entry.name === "__tests__" ? [] : rendererSourceFiles(full);
    }
    if (!/\.tsx?$/.test(entry.name) || /\.test\.tsx?$/.test(entry.name)) {
      return [];
    }
    return [full];
  });
}

// `loreLibCall: "repositoryCreate" as const` keeps its literal behind an
// assertion, so the initializer is not a literal node until it is unwrapped.
function unwrapAssertions(expression: Expression): Expression {
  let current = expression;
  while (
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isParenthesizedExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function isLoreLibCallKey(name: PropertyName): boolean {
  return (
    (ts.isIdentifier(name) || ts.isStringLiteral(name)) &&
    name.text === "loreLibCall"
  );
}

type ScanResult = {
  // Command name -> the first file:line that passes it.
  calls: Record<string, string>;
  // Call sites whose command is not statically readable, so no scan can pin
  // them to the list. Reported rather than skipped.
  opaque: string[];
};

// An AST walk rather than a regex: a regex cannot tell `as const`, a template
// literal and a variable apart, so it silently skips the call sites that would
// break at runtime.
function scanLoreLibCalls(files: string[]): ScanResult {
  const result: ScanResult = { calls: Object.create(null), opaque: [] };

  for (const file of files) {
    const source = ts.createSourceFile(
      file,
      readFileSync(file, "utf8"),
      ts.ScriptTarget.Latest,
      true,
      file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
    );

    const locate = (node: Node): string => {
      const { line } = source.getLineAndCharacterOfPosition(
        node.getStart(source)
      );
      return `${path.relative(RENDERER_SRC, file)}:${line + 1}`;
    };

    const visit = (node: Node): void => {
      if (ts.isPropertyAssignment(node) && isLoreLibCallKey(node.name)) {
        const value = unwrapAssertions(node.initializer);
        if (ts.isStringLiteralLike(value)) {
          result.calls[value.text] ??= locate(node);
        } else {
          result.opaque.push(
            `${locate(node)}: loreLibCall is not a string literal`
          );
        }
      } else if (
        ts.isShorthandPropertyAssignment(node) &&
        node.name.text === "loreLibCall"
      ) {
        result.opaque.push(
          `${locate(node)}: loreLibCall is shorthand, so the command is not statically readable`
        );
      }
      ts.forEachChild(node, visit);
    };

    ts.forEachChild(source, visit);
  }

  return result;
}

// Scanned once: parsing the whole renderer is the expensive part, and the
// assertions below read the same result.
const { calls, opaque } = scanLoreLibCalls(rendererSourceFiles(RENDERER_SRC));

describe("lore-allowlist", () => {
  it.each(["__proto__", "constructor", "toString", "hasOwnProperty"])(
    "rejects the prototype member %s",
    (name) => {
      expect(isLoreCommandName(name)).toBe(false);
    }
  );

  it("rejects unknown command names", () => {
    expect(isLoreCommandName("notARealLoreCommand")).toBe(false);
    expect(isLoreCommandName("")).toBe(false);
  });

  it("rejects non-strings, including one that stringifies to a command", () => {
    expect(isLoreCommandName(undefined)).toBe(false);
    expect(isLoreCommandName(42)).toBe(false);
    expect(isLoreCommandName({ toString: () => "branchList" })).toBe(false);
  });

  it.each([
    "storageGetFile",
    "storagePutFile",
    "logConfigure",
    "shutdown",
    "setThreadLimit",
    "version",
    "globalCallback",
    "repositoryDelete",
    "layerAdd",
    "layerRemove",
    "linkAdd",
  ])("rejects the SDK member %s, which the app does not call", (name) => {
    expect(isLoreCommandName(name)).toBe(false);
  });

  it.each([
    "fileObliterate",
    "branchReset",
    "revisionAmend",
    "authClear",
    "serviceStart",
  ])("rejects the unused command %s", (name) => {
    expect(isLoreCommandName(name)).toBe(false);
  });

  it("accepts known lore commands", () => {
    expect(isLoreCommandName("branchList")).toBe(true);
    expect(isLoreCommandName("revisionHistory")).toBe(true);
    expect(isLoreCommandName("repositoryStatus")).toBe(true);
    expect(isLoreCommandName("fileDirty")).toBe(true);
  });

  it("[mine-scope] accepts revisionGraphBranchList", () => {
    expect(isLoreCommandName("revisionGraphBranchList")).toBe(true);
    expect(isLoreCommandName("revisionGraphBranchResolve")).toBe(true);
  });

  it("contains every command exactly once", () => {
    const seen: Record<string, true> = {};
    for (const name of LORE_COMMAND_NAMES) {
      expect(seen[name], `duplicate command name: ${name}`).toBeUndefined();
      seen[name] = true;
    }
  });

  // Catches entries the SDK renamed or dropped (globalStore* became
  // sharedStore* in 0.12) — a stale entry would otherwise sit there unnoticed.
  it.each([...LORE_COMMAND_NAMES])(
    "%s is a function on the real SDK export",
    (name) => {
      expect(typeof (lore as unknown as Record<string, unknown>)[name]).toBe(
        "function"
      );
    }
  );

  describe("covers the renderer call sites", () => {
    // The scan can only pin call sites it can read. One it cannot is a hole in
    // the guarantee, not something to skip.
    it("finds every call site as a string literal", () => {
      expect(opaque).toEqual([]);
    });

    // A call the list lacks fails in the app with "Invalid lore method".
    it("allows every command the renderer invokes", () => {
      // A scan that silently stopped matching would otherwise pass vacuously.
      expect(Object.keys(calls).length).toBeGreaterThan(0);

      const unlisted = Object.entries(calls)
        .filter(([name]) => !isLoreCommandName(name))
        .map(([name, where]) => `${name} (${where})`);

      expect(unlisted).toEqual([]);
    });

    it("lists no command the renderer does not invoke", () => {
      const unused = LORE_COMMAND_NAMES.filter(
        (name) => !Object.hasOwn(calls, name)
      );
      expect(unused).toEqual([]);
    });

    it("matches the renderer call sites exactly", () => {
      expect([...LORE_COMMAND_NAMES].sort()).toEqual(Object.keys(calls).sort());
    });
  });
});

describe("describeLoreCall", () => {
  it("JSON-quotes a string name so it cannot forge a log line", () => {
    expect(describeLoreCall('storage" injected')).toBe('"storage\\" injected"');
  });

  it("reports only the type of a non-string", () => {
    expect(describeLoreCall(42)).toBe("<number>");
    expect(describeLoreCall(undefined)).toBe("<undefined>");
  });

  it("keeps a name at the cap intact", () => {
    const name = "a".repeat(64);
    expect(describeLoreCall(name)).toBe(`"${name}"`);
  });

  it("caps a longer name and marks the cut", () => {
    expect(describeLoreCall("a".repeat(5000))).toBe(`"${"a".repeat(64)}…"`);
  });
});
