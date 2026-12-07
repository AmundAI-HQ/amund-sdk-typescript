/**
 * Every OTLP span/resource attribute the SDK emits is under `amund.*` (MHQ-1951,
 * completed in 0.10.0). No pre-rebrand key is ever emitted.
 */

import type { ReadableSpan } from "@opentelemetry/sdk-trace-base";
import { afterEach, describe, expect, it } from "vitest";

import * as amund from "../src/index";
import { buildSdkResource, getEngine } from "../src/_internal/otel-provider";
import { buildRedactionConfig } from "../src/_internal/redaction";
import { SpanType } from "../src/_internal/spans";
import { runSync, spanSync } from "../src/_internal/tracing";

/** Pre-rebrand attribute namespaces, which must never be emitted. */
const LEGACY_KEY = /^morse(_ai)?[._]/i; // legacy-name-ok

afterEach(() => {
  amund._resetForTesting();
  getEngine().resetForTesting();
});

function recorder() {
  const engine = getEngine();
  engine.configure({
    endpoint: "http://127.0.0.1:1/api/v1/otlp/v1/traces",
    apiKey: "av_test", // pragma: allowlist secret
    sampleRate: 1.0,
    scheduleDelayMillis: 50,
    maxQueueSize: 4096,
    maxExportBatchSize: 512,
    maxFieldBytes: 65536,
    timeoutMillis: 1000,
    redactionConfig: buildRedactionConfig({ enabled: true }),
    captureForTests: true,
  } as never);
  return engine;
}

describe("amund.* attribute namespace", () => {
  it("emits the exact amund.* keys and no legacy key on any span or resource", async () => {
    const engine = recorder();
    runSync(
      {
        agentName: "amund-keys",
        threadId: "t-1",
        userId: "u-1",
        userMetadata: { plan: "pro" },
        recordKeys: { order: "A-1" },
        agentVersion: "v3",
      } as never,
      () => {
        amund.setOutcome(true, "resolved");
        amund.setPrompt("router", 2);
        spanSync({ name: "llm-call", type: SpanType.LLM, metadata: { region: "eu" } }, (h) => {
          if (h?.span) h.span.input_data = { q: 1 };
        });
      },
    );
    await engine.flush();
    const spans = engine.recorder!.spans as ReadableSpan[];
    const root = spans.find((s) => s.name === "amund-keys")!;
    const child = spans.find((s) => s.name === "llm-call")!;

    const a = root.attributes;
    for (const k of [
      "amund.agent",
      "amund.thread_id",
      "amund.user_id",
      "amund.user_metadata",
      "amund.outcome.success",
      "amund.outcome.label",
      "amund.record_key.order",
      "amund.agent_version",
      "amund.prompt.name",
      "amund.prompt.version",
    ]) {
      expect(a[k], k).toBeDefined();
    }
    expect(a["amund.agent"]).toBe("amund-keys");
    expect(a["amund.outcome.label"]).toBe("resolved");
    expect(child.attributes["amund.span_type"]).toBe("llm");
    expect(child.attributes["amund.metadata.region"]).toBe('"eu"');

    for (const s of spans) {
      expect(Object.keys(s.attributes).filter((k) => LEGACY_KEY.test(k))).toEqual([]);
      const res = (s.resource?.attributes ?? {}) as Record<string, unknown>;
      expect(Object.keys(res).filter((k) => LEGACY_KEY.test(k))).toEqual([]);
    }
  });

  it("buildSdkResource carries amund.process.service_name and no legacy key", () => {
    const r = buildSdkResource("svc") as unknown as { attributes: Record<string, unknown> };
    expect(r.attributes["amund.process.service_name"]).toBe("svc");
    expect(Object.keys(r.attributes).filter((k) => LEGACY_KEY.test(k))).toEqual([]);
  });
});
