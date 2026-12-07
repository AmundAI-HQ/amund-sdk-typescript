/**
 * `pnpm pack:published`: a release packs and publishes `@amundai/sdk` under its
 * in-repo name, with no rename step. scripts/smoke-packed.mjs (needs a build)
 * covers the packed tarball; this file keeps the cheap static guarantees in the
 * main suite.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  packDir,
  publishedPackageName,
  SDK_DIR,
  tarballName,
  // @ts-expect-error plain .mjs helper without type declarations
} from "../scripts/pack-published.mjs";

let work: string;
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "pack-published-test-"));
});
afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

describe("pack:published", () => {
  it("publishes the SDK as @amundai/sdk", () => {
    expect(publishedPackageName()).toBe("@amundai/sdk");
    expect(tarballName("@amundai/sdk", "0.8.0")).toBe("amundai-sdk-0.8.0.tgz");
  });

  it("the release workflow no longer rewrites the package name", () => {
    const wf = readFileSync(
      join(SDK_DIR, "../../../.github/workflows/release-typescript.yml"),
      "utf8",
    );
    expect(wf).not.toMatch(/pkg\.name\s*=/);
    expect(wf).not.toMatch(/PUBLISHED_PACKAGE_NAME/);
  });

  it("packs a package directory as-is", () => {
    const pkgDir = join(work, "pkg");
    mkdirSync(join(pkgDir, "dist"), { recursive: true });
    const original =
      JSON.stringify(
        { name: "@amund/fake", version: "9.9.9", files: ["dist"], main: "./dist/index.js" },
        null,
        2,
      ) + "\n";
    writeFileSync(join(pkgDir, "package.json"), original);
    writeFileSync(join(pkgDir, "dist", "index.js"), "export {};\n");

    const outDir = join(work, "out");
    const tarball = packDir({ dir: pkgDir, outDir });

    expect(tarball).toBe(join(outDir, "amund-fake-9.9.9.tgz"));
    const manifest = JSON.parse(
      execFileSync("tar", ["-xOzf", tarball, "package/package.json"], { encoding: "utf8" }),
    );
    expect(manifest.name).toBe("@amund/fake");
    expect(manifest.version).toBe("9.9.9");
    expect(readFileSync(join(pkgDir, "package.json"), "utf8")).toBe(original);
  }, 60_000); // shells out to `pnpm pack`, slow on a loaded CI runner
});
