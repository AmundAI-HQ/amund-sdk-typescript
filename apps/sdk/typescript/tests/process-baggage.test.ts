/**
 * Opt-in W3C `baggage` propagation tests (AmundAI-HQ/amund-agile#439).
 *
 * Verifies:
 *   - Explicit `injectProcessBaggage` / `extractProcessBaggage` round-trip
 *   - Privacy-safe invariant: `baggage` is NEVER auto-attached by
 *     `injectTraceparent`, `injectIntoRequestInit`, or `prepareLlmCall`
 *   - On extract inside an active run, calls `linkRecord()` per key and stamps
 *     `amund.process_id` onto the exported OTLP root span
 *   - Amund names only (`amund.process_id`, `amund.record_key.<type>`): zero `morse.*`
 */

import type { ReadableSpan } from "@opentelemetry/sdk-trace-base";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import * as amund from "../src/index";
import { getEngine } from "../src/_internal/otel-provider";
import { buildRedactionConfig } from "../src/_internal/redaction";
import {
  BAGGAGE_PROCESS_ID_KEY,
  BAGGAGE_RECORD_KEY_PREFIX,
  W3C_BAGGAGE_HEADER,
  W3C_TRACEPARENT_HEADER,
  extractProcessBaggage,
  injectIntoRequestInit,
  injectProcessBaggage,
  injectTraceparent,
  prepareLlmCall,
} from "../src/propagation";

const LEGACY_KEY = /^morse(_ai)?[._]/i; // legacy-name-ok

function configureCaptureEngine() {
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

beforeEach(() => {
  amund._resetForTesting();
  getEngine().resetForTesting();
  delete process.env.AMUND_API_KEY;
});

afterEach(() => {
  amund._resetForTesting();
  getEngine().resetForTesting();
  delete process.env.AMUND_API_KEY;
});

describe("injectProcessBaggage / extractProcessBaggage", () => {
  it("round-trips processId and recordKeys including special characters", () => {
    const headers: Record<string, string> = {};
    injectProcessBaggage(headers, {
      processId: "proc/support 42",
      recordKeys: {
        zendesk_ticket: 4812,
        order_id: "ord,99=a;b",
      },
    });

    expect(headers[W3C_BAGGAGE_HEADER]).toBeDefined();
    expect(headers[W3C_BAGGAGE_HEADER]).toContain(`${BAGGAGE_PROCESS_ID_KEY}=`);
    expect(headers[W3C_BAGGAGE_HEADER]).toContain(
      `${BAGGAGE_RECORD_KEY_PREFIX}zendesk_ticket=4812`,
    );
    expect(headers[W3C_BAGGAGE_HEADER]).not.toMatch(/morse/i);

    const extracted = extractProcessBaggage(headers);
    expect(extracted).toEqual({
      processId: "proc/support 42",
      recordKeys: {
        zendesk_ticket: "4812",
        order_id: "ord,99=a;b",
      },
    });
  });

  it("preserves unrelated W3C baggage members and properties when injecting", () => {
    const headers: Record<string, string> = {
      Baggage: "tenant=acme;tier=enterprise,amund.process_id=old-proc,region=us-east",
    };
    injectProcessBaggage(headers, {
      processId: "new-proc",
      recordKeys: { github_pr: "owner/repo#7" },
    });

    // Normalizes casing without leaving duplicate `Baggage` + `baggage` keys.
    expect("Baggage" in headers).toBe(false);
    expect(headers.baggage).toBe(
      "tenant=acme;tier=enterprise,amund.process_id=new-proc,region=us-east,amund.record_key.github_pr=owner%2Frepo%237",
    );
  });

  it("works with Fetch Headers objects", () => {
    const headers = new Headers({ baggage: "custom=1" });
    injectProcessBaggage(headers, {
      processId: "p-1",
      recordKeys: { stripe_charge: "ch_123" },
    });

    const parsed = extractProcessBaggage(headers);
    expect(parsed).toEqual({
      processId: "p-1",
      recordKeys: { stripe_charge: "ch_123" },
    });
  });

  it("strips W3C baggage properties on extract and ignores legacy morse.* keys", () => {
    const extracted = extractProcessBaggage({
      baggage:
        "amund.process_id=proc-7;ttl=60, amund.record_key.zendesk_ticket=4812;src=app, " +
        "morse.process_id=bad, morse.record_key.order=999, unrelated=ok",
    });

    expect(extracted).toEqual({
      processId: "proc-7",
      recordKeys: { zendesk_ticket: "4812" },
    });
  });

  it("is a no-op when no processId or valid recordKeys are supplied", () => {
    const headers: Record<string, string> = { "x-other": "1" };
    injectProcessBaggage(headers);
    expect(headers[W3C_BAGGAGE_HEADER]).toBeUndefined();
    expect(headers).toEqual({ "x-other": "1" });
  });

  it("returns null when baggage header is missing or has no Amund keys", () => {
    expect(extractProcessBaggage(null)).toBeNull();
    expect(extractProcessBaggage(undefined)).toBeNull();
    expect(extractProcessBaggage({})).toBeNull();
    expect(extractProcessBaggage({ baggage: "tenant=acme,foo=bar" })).toBeNull();
  });

  it("inherits active trace processId & recordKeys when options omitted, and allows explicit override", async () => {
    let inherited: Record<string, string> = {};
    let onlyProcess: Record<string, string> = {};

    await amund.runTraced(
      { agentName: "sender", processId: "proc-active", recordKeys: { zendesk_ticket: "4812" } },
      async () => {
        inherited = injectProcessBaggage({});
        onlyProcess = injectProcessBaggage({}, { recordKeys: {} });
      },
    );

    expect(extractProcessBaggage(inherited)).toEqual({
      processId: "proc-active",
      recordKeys: { zendesk_ticket: "4812" },
    });
    expect(extractProcessBaggage(onlyProcess)).toEqual({
      processId: "proc-active",
      recordKeys: {},
    });
  });
});

describe("privacy-safe invariant: NEVER auto-attach baggage", () => {
  it("injectTraceparent, injectIntoRequestInit, and prepareLlmCall never attach baggage", async () => {
    await amund.runTraced(
      {
        agentName: "triage-bot",
        processId: "proc-secret-1",
        recordKeys: { zendesk_ticket: "ticket-999", customer_order: "ord-777" },
      },
      async () => {
        const tpHeaders: Record<string, string> = {};
        injectTraceparent(tpHeaders);
        expect(tpHeaders[W3C_TRACEPARENT_HEADER]).toBeDefined();
        expect(tpHeaders[W3C_BAGGAGE_HEADER]).toBeUndefined();

        const reqInit = injectIntoRequestInit({ headers: { "x-app": "1" } });
        const reqHeaders = reqInit.headers as Headers;
        expect(reqHeaders.get(W3C_TRACEPARENT_HEADER)).not.toBeNull();
        expect(reqHeaders.get(W3C_BAGGAGE_HEADER)).toBeNull();

        const llmOpts = prepareLlmCall({ headers: { "x-llm": "1" } }, "a".repeat(32)) as {
          headers: Record<string, string>;
        };
        expect(llmOpts.headers[W3C_TRACEPARENT_HEADER]).toBeDefined();
        expect(llmOpts.headers[W3C_BAGGAGE_HEADER]).toBeUndefined();
      },
    );
  });
});

describe("extractProcessBaggage inside a receiving agent run", () => {
  it("calls linkRecord for each key and stamps amund.process_id on the OTLP root span", async () => {
    const engine = configureCaptureEngine();
    const wireHeaders: Record<string, string> = {};
    injectProcessBaggage(wireHeaders, {
      processId: "proc-a2a-99",
      recordKeys: { zendesk_ticket: "4812", order_id: "ord-55" },
    });

    await amund.runTraced({ agentName: "reply-bot" }, async () => {
      const ctx = extractProcessBaggage(wireHeaders);
      expect(ctx).toEqual({
        processId: "proc-a2a-99",
        recordKeys: { zendesk_ticket: "4812", order_id: "ord-55" },
      });
    });

    await engine.flush();
    const spans = engine.recorder!.spans as ReadableSpan[];
    const root = spans.find((s) => s.name === "reply-bot");
    expect(root).toBeDefined();
    expect(root!.attributes["amund.process_id"]).toBe("proc-a2a-99");
    expect(root!.attributes["amund.record_key.zendesk_ticket"]).toBe("4812");
    expect(root!.attributes["amund.record_key.order_id"]).toBe("ord-55");

    for (const s of spans) {
      expect(Object.keys(s.attributes).filter((k) => LEGACY_KEY.test(k))).toEqual([]);
    }
  });

  it("does not mutate the active trace when apply: false is passed", async () => {
    const engine = configureCaptureEngine();
    const wireHeaders = injectProcessBaggage(
      {},
      { processId: "proc-peek", recordKeys: { order_id: "ord-1" } },
    );

    await amund.runTraced({ agentName: "peek-bot" }, async () => {
      const ctx = extractProcessBaggage(wireHeaders, { apply: false });
      expect(ctx?.processId).toBe("proc-peek");
    });

    await engine.flush();
    const spans = engine.recorder!.spans as ReadableSpan[];
    const root = spans.find((s) => s.name === "peek-bot")!;
    expect(root.attributes["amund.process_id"]).toBeUndefined();
    expect(root.attributes["amund.record_key.order_id"]).toBeUndefined();
  });
});
