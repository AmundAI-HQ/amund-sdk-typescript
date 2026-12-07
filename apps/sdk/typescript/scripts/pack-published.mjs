#!/usr/bin/env node
/**
 * `pnpm pack:published` — pack the SDK exactly as a release ships it.
 *
 * The in-repo name IS the published name (`@amundai/sdk`), so there is no
 * rename step. The tarball is produced by `pnpm pack` (which replaces any
 * `workspace:` ranges with real versions, as `pnpm publish` would).
 *
 * `.github/workflows/release-typescript.yml` calls this script, smoke-tests the
 * tarball with `scripts/smoke-packed.mjs`, and publishes that same file.
 *
 * Usage:
 *   pnpm pack:published                 # build, pack into $TMPDIR/amund-sdk-published
 *   pnpm pack:published --no-build      # reuse the existing dist/ folder
 *   pnpm pack:published --out <dir>     # choose the output directory
 *
 * Prints the absolute tarball path on the last line of stdout.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const SDK_DIR = resolve(HERE, "..");

function readPkg(dir) {
  return JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
}

/** The npm name a package directory publishes under (its package.json `name`). */
export function publishedPackageName(dir = SDK_DIR) {
  return readPkg(dir).name;
}

/** `@scope/name` + version -> the file name `npm pack` / `pnpm pack` writes. */
export function tarballName(name, version) {
  return `${name.replace(/^@/, "").replace("/", "-")}-${version}.tgz`;
}

/**
 * Pack one package directory with `pnpm pack` (so `workspace:` ranges are
 * replaced by real versions, as `pnpm publish` would).
 *
 * @param {{ dir: string, outDir: string }} opts
 * @returns {string} absolute path to the tarball
 */
export function packDir({ dir, outDir }) {
  const pkg = readPkg(dir);
  if (!existsSync(join(dir, "dist"))) {
    throw new Error(`No dist/ in ${dir}. Build first (or run without --no-build).`);
  }
  const dest = resolve(outDir);
  mkdirSync(dest, { recursive: true });
  execFileSync("pnpm", ["pack", "--pack-destination", dest], {
    cwd: dir,
    stdio: ["ignore", "pipe", "inherit"],
  });
  const tarball = join(dest, tarballName(pkg.name, pkg.version));
  if (!existsSync(tarball)) throw new Error(`pnpm pack did not write ${tarball}`);
  return tarball;
}

/**
 * Build (optionally) and pack `@amundai/sdk`.
 *
 * @param {{ outDir?: string, build?: boolean, sdkDir?: string }} opts
 * @returns {{ sdk: string }} absolute tarball path
 */
export function packPublished({
  outDir = join(tmpdir(), "amund-sdk-published"),
  build = true,
  sdkDir = SDK_DIR,
} = {}) {
  if (build) {
    execFileSync("pnpm", ["run", "build"], { cwd: sdkDir, stdio: "inherit" });
  }
  return { sdk: packDir({ dir: sdkDir, outDir }) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf("--out");
  const { sdk } = packPublished({
    build: !args.includes("--no-build"),
    ...(outIdx >= 0 && args[outIdx + 1] ? { outDir: args[outIdx + 1] } : {}),
  });
  console.log(`\nPacked ${publishedPackageName(SDK_DIR)}:`);
  console.log(sdk);
}
