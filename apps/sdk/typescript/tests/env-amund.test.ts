/**
 * Every SDK env var is read as `AMUND_<NAME>` only. 0.10.0 removed the
 * pre-rebrand fallback prefix, so a legacy-prefixed variable is ignored.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import * as env from "../src/_internal/env";
import { isLegacyIdentity } from "../src/_internal/agent-name";
import { revisionFromEnv } from "../src/_internal/revision";
import { propagationEnabled, setPropagateDefault } from "../src/propagation";

/** The pre-0.10.0 prefix, which must now be ignored. */
const LEGACY = "MORSE_"; // legacy-name-ok

const NAMES = [
  "API_KEY",
  "ENDPOINT",
  "FLUSH_INTERVAL_SECONDS",
  "DISABLED",
  "SDK_DEBUG",
  "SDK_DISABLE_TELEMETRY",
  "DISABLE_AUTO_DETECT",
  "INTERNAL_SOURCE",
  "SAMPLE_RATE",
  "MAX_FIELD_BYTES",
  "MAX_QUEUE_SIZE",
  "MAX_BATCH_SIZE",
  "LEGACY_TRANSPORT",
  "CAPTURE_DB",
  "CAPTURE_HTTP",
  "CAPTURE_QUEUE",
  "CAPTURE_INFRA",
  "CAPTURE_HTTP_EXCLUDE_HOSTS",
  "CAPTURE_QUEUE_CONSUMER",
  "PROPAGATE_TRACE_CONTEXT",
  "AGENT_IDENTITY",
  "GIT_REVISION",
];

const saved: Record<string, string | undefined> = {};

function clearAll(): void {
  for (const n of NAMES) {
    delete process.env[`AMUND_${n}`];
    delete process.env[`${LEGACY}${n}`];
  }
}

beforeEach(() => {
  for (const n of NAMES) {
    saved[`AMUND_${n}`] = process.env[`AMUND_${n}`];
    saved[`${LEGACY}${n}`] = process.env[`${LEGACY}${n}`];
  }
  clearAll();
});

afterEach(() => {
  clearAll();
  for (const [k, v] of Object.entries(saved)) if (v !== undefined) process.env[k] = v;
  setPropagateDefault(undefined);
});

describe("readSdkEnv", () => {
  it("names the AMUND_ variable", () => {
    expect(env.sdkEnvName("API_KEY")).toBe("AMUND_API_KEY");
  });

  it("returns undefined when unset", () => {
    expect(env.readSdkEnv("API_KEY")).toBeUndefined();
  });

  it("reads AMUND_", () => {
    process.env.AMUND_API_KEY = "from-amund"; // pragma: allowlist secret
    expect(env.readSdkEnv("API_KEY")).toBe("from-amund");
  });

  it("ignores the legacy prefix", () => {
    process.env[`${LEGACY}API_KEY`] = "legacy"; // pragma: allowlist secret
    expect(env.readSdkEnv("API_KEY")).toBeUndefined();
  });

  it("readSdkEnvFrom reads AMUND_ from an explicit env object", () => {
    expect(env.readSdkEnvFrom({ AMUND_X: "a" }, "X")).toBe("a");
    expect(env.readSdkEnvFrom({ [`${LEGACY}X`]: "m" }, "X")).toBeUndefined();
    expect(env.readSdkEnvFrom({}, "X")).toBeUndefined();
    expect(env.readSdkEnvFrom(undefined, "X")).toBeUndefined();
  });
});

describe("every env getter reads AMUND_ and ignores the legacy prefix", () => {
  type Case = {
    name: string;
    read: () => unknown;
    amund: string;
    expectAmund: unknown;
  };
  const cases: Case[] = [
    {
      name: "API_KEY",
      read: env.getApiKey,
      amund: "a",
      expectAmund: "a",
    },
    {
      name: "ENDPOINT",
      read: env.getEndpoint,
      amund: "https://a.example",
      expectAmund: "https://a.example",
    },
    {
      name: "FLUSH_INTERVAL_SECONDS",
      read: () => env.getFlushIntervalSeconds(),
      amund: "5",
      expectAmund: 5,
    },
    {
      name: "DISABLED",
      read: env.isDisabled,
      amund: "1",
      expectAmund: true,
    },
    {
      name: "SDK_DEBUG",
      read: env.isDebug,
      amund: "true",
      expectAmund: true,
    },
    {
      name: "SDK_DISABLE_TELEMETRY",
      read: env.isTelemetryDisabled,
      amund: "1",
      expectAmund: true,
    },
    {
      name: "DISABLE_AUTO_DETECT",
      read: env.isAutoDetectDisabled,
      amund: "1",
      expectAmund: true,
    },
    {
      name: "INTERNAL_SOURCE",
      read: env.getInternalSource,
      amund: "copilot",
      expectAmund: "copilot",
    },
    {
      name: "SAMPLE_RATE",
      read: () => env.getSampleRate(),
      amund: "0.25",
      expectAmund: 0.25,
    },
    {
      name: "MAX_FIELD_BYTES",
      read: () => env.getMaxFieldBytes(),
      amund: "100",
      expectAmund: 100,
    },
    {
      name: "MAX_QUEUE_SIZE",
      read: () => env.getMaxQueueSize(),
      amund: "10",
      expectAmund: 10,
    },
    {
      name: "MAX_BATCH_SIZE",
      read: () => env.getMaxBatchSize(),
      amund: "3",
      expectAmund: 3,
    },
    {
      name: "LEGACY_TRANSPORT",
      read: env.isLegacyTransport,
      amund: "1",
      expectAmund: true,
    },
    {
      name: "CAPTURE_DB",
      read: env.isDbCaptureEnabled,
      amund: "0",
      expectAmund: false,
    },
    {
      name: "CAPTURE_QUEUE_CONSUMER",
      read: env.isQueueConsumerEnabled,
      amund: "1",
      expectAmund: true,
    },
    {
      name: "CAPTURE_HTTP_EXCLUDE_HOSTS",
      read: env.getHttpExcludeHosts,
      amund: "a.com",
      expectAmund: ["a.com"],
    },
    {
      name: "GIT_REVISION",
      read: revisionFromEnv,
      amund: "aaa111",
      expectAmund: "aaa111",
    },
  ];

  for (const c of cases) {
    it(`${c.name}: AMUND_ is read, legacy prefix is not`, () => {
      const unset = c.read();
      process.env[`${LEGACY}${c.name}`] = c.amund;
      expect(c.read()).toEqual(unset);
      delete process.env[`${LEGACY}${c.name}`];

      process.env[`AMUND_${c.name}`] = c.amund;
      expect(c.read()).toEqual(c.expectAmund);
    });
  }

  it("CAPTURE_INFRA: AMUND_ umbrella applies; a specific AMUND_ flag still wins", () => {
    process.env.AMUND_CAPTURE_INFRA = "0";
    expect(env.isCaptureEnabled("CAPTURE_QUEUE")).toBe(false);
    process.env.AMUND_CAPTURE_QUEUE = "1";
    expect(env.isCaptureEnabled("CAPTURE_QUEUE")).toBe(true);
  });

  it("AGENT_IDENTITY (agent-name.ts)", () => {
    expect(isLegacyIdentity({ AMUND_AGENT_IDENTITY: "legacy" })).toBe(true);
    expect(isLegacyIdentity({ [`${LEGACY}AGENT_IDENTITY`]: "legacy" })).toBe(false);
    process.env.AMUND_AGENT_IDENTITY = "legacy";
    expect(isLegacyIdentity()).toBe(true);
  });

  it("PROPAGATE_TRACE_CONTEXT (propagation.ts)", () => {
    expect(propagationEnabled()).toBe(true);
    process.env[`${LEGACY}PROPAGATE_TRACE_CONTEXT`] = "false";
    expect(propagationEnabled()).toBe(true);
    process.env.AMUND_PROPAGATE_TRACE_CONTEXT = "off";
    expect(propagationEnabled()).toBe(false);
  });
});

describe("all env reads go through the helper", () => {
  function walk(dir: string): string[] {
    return readdirSync(dir).flatMap((f) => {
      const p = join(dir, f);
      return statSync(p).isDirectory() ? walk(p) : p.endsWith(".ts") ? [p] : [];
    });
  }

  it("no src file reads an AMUND_ variable directly", () => {
    const offenders: string[] = [];
    for (const file of walk(join(__dirname, "..", "src"))) {
      const code = readFileSync(file, "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "");
      if (/(?:env\??\.|env\[\s*["'`])AMUND_/.test(code)) offenders.push(file);
      if (/["'`]AMUND_[A-Z_]+["'`]/.test(code) && !file.endsWith("env.ts")) {
        offenders.push(file);
      }
    }
    expect(offenders).toEqual([]);
  });
});
