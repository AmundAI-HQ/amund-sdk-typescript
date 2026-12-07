#!/usr/bin/env node
/**
 * Install the packed `@amundai/sdk` tarball into a scratch project OUTSIDE the
 * repo (OS temp dir) and prove, the way a customer would hit it, that every
 * subpath:
 *
 *   - imports under ESM and requires under CJS, exporting something,
 *   - type-checks under `moduleResolution: nodenext`.
 *
 * Usage:
 *   node scripts/smoke-packed.mjs <amundai-sdk.tgz>
 *   node scripts/smoke-packed.mjs            # packs first (pack:published --no-build)
 *
 * Needs network access to the npm registry for @amundai/sdk's own dependencies.
 * Exit code 0 = all good. The scratch dir is removed unless KEEP_SMOKE_DIR=1.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { packPublished, SDK_DIR } from "./pack-published.mjs";

const args = process.argv.slice(2);
const sdkTgz = args.length >= 1 ? resolve(args[0]) : packPublished({ build: false }).sdk;

const work = mkdtempSync(join(tmpdir(), "amund-sdk-smoke-"));
console.log(`scratch project: ${work}`);

function run(cmd, cmdArgs, opts = {}) {
  return execFileSync(cmd, cmdArgs, { cwd: work, encoding: "utf8", ...opts });
}

try {
  writeFileSync(
    join(work, "package.json"),
    JSON.stringify(
      {
        name: "amund-sdk-smoke",
        private: true,
        version: "0.0.0",
        dependencies: { "@amundai/sdk": `file:${sdkTgz}` },
      },
      null,
      2,
    ),
  );
  run("npm", ["install", "--no-audit", "--no-fund", "--loglevel=error"], { stdio: "inherit" });

  const sdkPkg = JSON.parse(
    readFileSync(join(work, "node_modules", "@amundai/sdk", "package.json"), "utf8"),
  );
  const subs = Object.keys(sdkPkg.exports)
    .filter((k) => k !== "./package.json")
    .map((k) => (k === "." ? "" : k.slice(1)));

  writeFileSync(
    join(work, "check.mjs"),
    `
const subs = ${JSON.stringify(subs)};
for (const s of subs) {
  const real = await import("@amundai/sdk" + s);
  if (Object.keys(real).length === 0) throw new Error("ESM @amundai/sdk" + s + " exported nothing");
}
const m = await import("@amundai/sdk");
if (typeof m.init !== "function" || typeof m.version !== "string") throw new Error("ESM @amundai/sdk surface broken");
console.log("ESM ok: " + subs.length + " subpaths, @amundai/sdk " + m.version);
`,
  );
  writeFileSync(
    join(work, "check.cjs"),
    `
const subs = ${JSON.stringify(subs)};
for (const s of subs) {
  const real = require("@amundai/sdk" + s);
  if (Object.keys(real).length === 0) throw new Error("CJS @amundai/sdk" + s + " exported nothing");
}
const amund = require("@amundai/sdk");
if (typeof amund.init !== "function") throw new Error("CJS surface broken");
console.log("CJS ok: " + subs.length + " subpaths");
`,
  );
  process.stdout.write(run(process.execPath, ["check.mjs"]));
  process.stdout.write(run(process.execPath, ["check.cjs"]));

  // Types: every subpath resolves under nodenext.
  const lines = subs.map(
    (s, i) => `import * as sub${i} from "@amundai/sdk${s}";\nexport { sub${i} };`,
  );
  lines.push(`import * as amund from "@amundai/sdk";`);
  lines.push(`export const initFn: (o?: { apiKey?: string }) => void = amund.init;`);
  writeFileSync(join(work, "types.mts"), lines.join("\n") + "\n");
  writeFileSync(
    join(work, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        module: "nodenext",
        moduleResolution: "nodenext",
        target: "es2022",
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        types: [],
      },
      files: ["types.mts"],
    }),
  );
  const tsc = join(
    dirname(createRequire(join(SDK_DIR, "package.json")).resolve("typescript")),
    "..",
    "bin",
    "tsc",
  );
  run(process.execPath, [tsc, "-p", "tsconfig.json"], { stdio: "inherit" });
  console.log(`types ok: ${subs.length} subpaths (nodenext)`);
  console.log("smoke-packed: PASS");
} finally {
  if (process.env.KEEP_SMOKE_DIR === "1") console.log(`kept ${work}`);
  else rmSync(work, { recursive: true, force: true });
}
