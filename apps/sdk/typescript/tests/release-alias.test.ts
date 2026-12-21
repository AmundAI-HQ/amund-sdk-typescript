// @spec: REL-ID-02
import { describe, expect, it } from "vitest";
import { normalizeAgentVersion, resolveAgentVersionAlias } from "../src/_internal/attribution";
import { init } from "../src/index";
import { runSync } from "../src/_internal/tracing";

describe("release alias of agentVersion (REL-ID-02)", () => {
  it("strips control characters, trims, and truncates to 128 chars", () => {
    expect(normalizeAgentVersion("v1\x00\x07\n.2\x7f")).toBe("v1.2");
    const longVal = "a".repeat(150);
    expect(normalizeAgentVersion(longVal)?.length).toBe(128);
    expect(normalizeAgentVersion("\x00\x1f   ")).toBeUndefined();
  });

  it("accepts single or matching values", () => {
    expect(resolveAgentVersionAlias(undefined, "v2")).toBe("v2");
    expect(resolveAgentVersionAlias("v2", undefined)).toBe("v2");
    expect(resolveAgentVersionAlias(" v2 ", "v2\n")).toBe("v2");
    expect(resolveAgentVersionAlias(undefined, undefined)).toBeUndefined();
  });

  it("throws from init() when release and agentVersion conflict", () => {
    const fakeKey = "mhq_test_key"; // pragma: allowlist secret
    expect(() => init({ apiKey: fakeKey, release: "v2", agentVersion: "v3" })).toThrow(
      /conflicting/i,
    );
    expect(() => init({ apiKey: fakeKey, release: "", agentVersion: "v1" })).toThrow(
      /conflicting/i,
    );
  });

  it("throws from runSync() when release and agentVersion conflict", () => {
    expect(() =>
      runSync({ agentName: "support-bot", release: "v2", agentVersion: "v3" }, () => "ok"),
    ).toThrow(/conflicting/i);
  });

  it("sets state.agentVersion from release alias with control chars stripped", () => {
    let seen: string | undefined;
    runSync({ agentName: "support-bot", release: "v2.1\x00" }, (handle) => {
      seen = handle._state.agentVersion;
    });
    expect(seen).toBe("v2.1");
  });
});
