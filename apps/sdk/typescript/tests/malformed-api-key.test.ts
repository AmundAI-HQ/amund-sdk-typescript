/** A badly pasted API key must not break the host app: one warning, SDK off. */

import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

import * as amund from "../src/index";

const ENDPOINT = "http://127.0.0.1:9/api/v1/traces/batch";
const ENV_KEYS = ["AMUND_API_KEY", "AMUND_CAPTURE_QUEUE_CONSUMER", "AMUND_ENDPOINT"];
const HEX64 = "a".repeat(64);

let warn: MockInstance<typeof console.warn>;
let fetchSpy: MockInstance<typeof fetch>;

const lines = (): string[] => warn.mock.calls.map((c) => String(c[0]));

beforeEach(() => {
  amund._resetForTesting();
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.AMUND_ENDPOINT = ENDPOINT;
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
  fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no network in tests"));
});

afterEach(() => {
  amund._resetForTesting();
  for (const k of ENV_KEYS) delete process.env[k];
  vi.restoreAllMocks();
});

describe("malformed API key", () => {
  it.each([
    "mhq_bad key",
    "mhq_bad\nkey",
    "mhq_bad\r\nkey",
    "mhq_\x00key",
    "mhq_\x7fkey",
    "mhq_ab\u2022\u2022\u2022\u2022", // copied while masked
    "mhq_ab\u200bcd", // zero-width space
  ])("init() warns once, without the key, and does not throw (%j)", (apiKey) => {
    expect(() => amund.init({ apiKey })).not.toThrow();
    amund.init({ apiKey });
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toContain("space or line break");
    expect(lines()[0]).toContain("tracing is off");
    expect(lines()[0]).not.toContain("mhq_");
  });

  it("in AMUND_API_KEY never reaches the host app, whichever call comes first", async () => {
    process.env.AMUND_API_KEY = "mhq_bad key"; // pragma: allowlist secret
    process.env.AMUND_CAPTURE_QUEUE_CONSUMER = "1";
    expect(amund.run("a", () => 1)).toBe(1);
    expect(await amund.runTraced({ agentName: "a" }, async () => 2)).toBe(2);
    expect(await amund.continueFromBullMqJob({}, "w", () => 3)).toBe(3);
    expect(await amund.continueFromSqsMessage({}, "w", () => 4)).toBe(4);
    expect(() => amund.track({ agentId: "a", runData: {} })).not.toThrow();
    expect(() => amund.log("hello")).not.toThrow();
    await amund.recordOutcomeByKey({ keyType: "t", keyValue: "1", success: true });
    await amund.flush();
    expect(lines().filter((l) => l.includes("looks malformed"))).toHaveLength(1);
    expect(lines().join()).not.toContain("mhq_");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("getPrompt() still throws its own error", async () => {
    process.env.AMUND_API_KEY = "mhq_bad key"; // pragma: allowlist secret
    await expect(amund.getPrompt("p")).rejects.toBeInstanceOf(amund.PromptError);
  });

  it("ignores space around a key passed to init()", () => {
    amund.init({ apiKey: ` mhq_prod_${HEX64}\n` }); // pragma: allowlist secret
    expect(lines()).toEqual([]);
  });
});
