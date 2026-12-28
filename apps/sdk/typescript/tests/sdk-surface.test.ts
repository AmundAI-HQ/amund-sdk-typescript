/**
 * Public SDK surface contract test (Track A — A1c).
 *
 * Uses the TypeScript Compiler API to extract the live signatures and
 * option-object keys of the public outcome & tracing entrypoints from
 * `src/index.ts` and asserts exact equality with the committed
 * `sdk_surface.json`.
 *
 * API and web install-snippet tests validate their generated TypeScript
 * snippets against a copy of `sdk_surface.json` pinned to this SDK version.
 * Any signature drift here fails in the SDK's own CI before it can silently
 * break snippets downstream.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SDK_ROOT = path.resolve(__dirname, "..");
const SRC_ROOT = path.join(SDK_ROOT, "src");
const INDEX_PATH = path.join(SRC_ROOT, "index.ts");
const PACKAGE_JSON_PATH = path.join(SDK_ROOT, "package.json");
const SURFACE_PATH = path.join(SDK_ROOT, "sdk_surface.json");

interface SurfaceOptionKey {
  name: string;
  required: boolean;
}

interface SurfaceParameter {
  name: string;
  required: boolean;
  optionKeys?: SurfaceOptionKey[];
}

interface SurfaceSignature {
  parameters: SurfaceParameter[];
}

interface SurfaceSymbol {
  signatures: SurfaceSignature[];
}

interface SdkSurface {
  sdk: string;
  version: string;
  symbols: Record<string, SurfaceSymbol>;
}

function isDeclaredInSdkSrc(symbol: ts.Symbol | undefined): boolean {
  if (!symbol) return false;
  const decls = symbol.getDeclarations();
  if (!decls || decls.length === 0) return false;
  return decls.some((decl) => {
    const filePath = path.resolve(decl.getSourceFile().fileName);
    return filePath.startsWith(SRC_ROOT + path.sep);
  });
}

function unwrapOptionObjectType(checker: ts.TypeChecker, type: ts.Type): ts.Type | null {
  // Strip `undefined` / `null` from optional parameter unions.
  let current = type;
  if (current.isUnion()) {
    const nonNullish = current.types.filter(
      (member) => (member.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null)) === 0,
    );
    if (nonNullish.length === 1) {
      current = nonNullish[0]!;
    } else {
      return null;
    }
  }

  // Unwrap `readonly T[]` / `T[]` so array-of-event parameters expose event keys.
  const symName = current.getSymbol()?.getName();
  if (checker.isArrayType(current) || symName === "ReadonlyArray") {
    const elemType = checker.getIndexTypeOfType(current, ts.IndexKind.Number);
    if (elemType) {
      current = elemType;
    }
  }

  // Only expand SDK-owned object/interface types (never primitives, functions, or stdlib types).
  if ((current.flags & ts.TypeFlags.Object) === 0) return null;
  if (current.getCallSignatures().length > 0) return null;
  const symbol = current.getSymbol() ?? current.aliasSymbol;
  if (!isDeclaredInSdkSrc(symbol)) return null;

  return current;
}

function extractOptionKeys(checker: ts.TypeChecker, type: ts.Type): SurfaceOptionKey[] {
  const objectType = unwrapOptionObjectType(checker, type);
  if (!objectType) return [];

  return checker
    .getPropertiesOfType(objectType)
    .map((prop) => ({
      name: prop.getName(),
      required: (prop.flags & ts.SymbolFlags.Optional) === 0,
    }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

function extractSignatures(
  checker: ts.TypeChecker,
  type: ts.Type,
  location: ts.Node,
): SurfaceSymbol {
  const signatures: SurfaceSignature[] = type.getCallSignatures().map((sig) => {
    const parameters: SurfaceParameter[] = sig.getParameters().map((param) => {
      const decl = param.valueDeclaration;
      const paramDecl = decl && ts.isParameter(decl) ? decl : undefined;
      const isOptional =
        (param.flags & ts.SymbolFlags.Optional) !== 0 ||
        Boolean(paramDecl?.questionToken) ||
        Boolean(paramDecl?.initializer) ||
        Boolean(paramDecl?.dotDotDotToken);
      const paramType = checker.getTypeOfSymbolAtLocation(param, decl ?? location);
      const optionKeys = extractOptionKeys(checker, paramType);
      const entry: SurfaceParameter = {
        name: param.getName(),
        required: !isOptional,
      };
      if (optionKeys.length > 0) {
        entry.optionKeys = optionKeys;
      }
      return entry;
    });
    return { parameters };
  });

  return { signatures };
}

export function buildLiveSurface(): SdkSurface {
  const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, "utf-8")) as {
    name: string;
    version: string;
  };

  const configPath = path.join(SDK_ROOT, "tsconfig.json");
  const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
  if (configFile.error) {
    throw new Error(ts.flattenDiagnosticMessageText(configFile.error.messageText, "\n"));
  }
  const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, SDK_ROOT);
  const program = ts.createProgram([INDEX_PATH], parsed.options);
  const checker = program.getTypeChecker();
  const sourceFile = program.getSourceFile(INDEX_PATH);
  if (!sourceFile) {
    throw new Error(`Could not load source file ${INDEX_PATH}`);
  }

  const moduleSymbol = checker.getSymbolAtLocation(sourceFile);
  if (!moduleSymbol) {
    throw new Error(`Could not resolve module symbol for ${INDEX_PATH}`);
  }
  const exportsMap = new Map(
    checker.getExportsOfModule(moduleSymbol).map((sym) => [sym.getName(), sym]),
  );

  const resolveExport = (name: string): ts.Symbol => {
    const raw = exportsMap.get(name);
    if (!raw) {
      throw new Error(`Expected export "${name}" not found in ${INDEX_PATH}`);
    }
    return (raw.flags & ts.SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(raw) : raw;
  };

  const extractExportedFn = (name: string): SurfaceSymbol => {
    const sym = resolveExport(name);
    const fnType = checker.getTypeOfSymbolAtLocation(sym, sourceFile);
    return extractSignatures(checker, fnType, sourceFile);
  };

  const runHandleSym = resolveExport("RunHandle");
  const runHandleType = checker.getDeclaredTypeOfSymbol(runHandleSym);
  const runHandleSetOutcome = runHandleType.getProperty("setOutcome");
  if (!runHandleSetOutcome) {
    throw new Error('Expected method "setOutcome" on exported interface "RunHandle"');
  }
  const runHandleSetOutcomeType = checker.getTypeOfSymbolAtLocation(
    runHandleSetOutcome,
    sourceFile,
  );

  return {
    sdk: pkg.name,
    version: pkg.version,
    symbols: {
      run: extractExportedFn("run"),
      runTraced: extractExportedFn("runTraced"),
      linkRecord: extractExportedFn("linkRecord"),
      setOutcome: extractExportedFn("setOutcome"),
      "RunHandle.setOutcome": extractSignatures(checker, runHandleSetOutcomeType, sourceFile),
      recordOutcomeByKey: extractExportedFn("recordOutcomeByKey"),
    },
  };
}

describe("SDK public surface contract (A1c)", () => {
  it("matches committed sdk_surface.json", () => {
    expect(
      fs.existsSync(SURFACE_PATH),
      `Missing ${SURFACE_PATH}. Commit the generated sdk_surface.json.`,
    ).toBe(true);
    const committed = JSON.parse(fs.readFileSync(SURFACE_PATH, "utf-8")) as SdkSurface;
    const live = buildLiveSurface();
    expect(live).toEqual(committed);
  }, 30_000);
});
