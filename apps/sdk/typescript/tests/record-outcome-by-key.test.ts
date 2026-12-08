/**
 * Tests for `deriveRestBaseUrl` and `recordOutcomeByKey` (AmundAI-HQ/amund-agile#439).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as amund from "../src/index";
import {
  DEFAULT_OUTCOME_SOURCE,
  MAX_OUTCOME_EVENTS_PER_BATCH,
  deriveRestBaseUrl,
  type RecordOutcomeByKeyResult,
} from "../src/outcomes";

function fakeResult(overrides: Partial<RecordOutcomeByKeyResult> = {}): RecordOutcomeByKeyResult {
  return {
    event_id: null,
    matched: 1,
    applied: 1,
    kept_higher_confidence: 0,
    kept_newer: 0,
    kept_note: null,
    pending: false,
    truncated: false,
    key_type_seen: true,
    trace_ids: ["tr-1"],
    state_only: false,
    ...overrides,
  };
}

let originalFetch: typeof globalThis.fetch;

beforeEach(() => {
  amund._resetForTesting();
  delete process.env.AMUND_API_KEY;
  delete process.env.AMUND_ENDPOINT;
  delete process.env.AMUND_DISABLED;
  originalFetch = globalThis.fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
  amund._resetForTesting();
  delete process.env.AMUND_API_KEY;
  delete process.env.AMUND_ENDPOINT;
  delete process.env.AMUND_DISABLED;
});

describe("deriveRestBaseUrl", () => {
  it.each([
    ["https://api.amundai.com/api/v1/traces/batch", "https://api.amundai.com"],
    ["https://api.amundai.com/api/v1/otlp/v1/traces", "https://api.amundai.com"],
    ["https://api.amundai.com/v1/traces", "https://api.amundai.com"],
    ["https://api.amundai.com/traces/batch", "https://api.amundai.com"],
    ["https://api.amundai.com/api/v1/logs/ingest", "https://api.amundai.com"],
    ["https://api.amundai.com/api/v1", "https://api.amundai.com"],
    ["https://api.amundai.com/", "https://api.amundai.com"],
    ["https://api.amundai.com", "https://api.amundai.com"],
    ["http://localhost:8000/", "http://localhost:8000"],
    ["http://localhost:8000/api/v1/traces/batch?foo=bar#frag", "http://localhost:8000"],
    ["https://proxy.example.com/amund/api/v1/traces/batch", "https://proxy.example.com/amund"],
    ["https://proxy.example.com/amund/v1/traces", "https://proxy.example.com/amund"],
    ["https://proxy.example.com/amund/", "https://proxy.example.com/amund"],
    ["https://api.amundai.com/v1/traces/api/v1/traces/batch", "https://api.amundai.com"],
  ])("derives REST base from %s -> %s", (input, expected) => {
    expect(deriveRestBaseUrl(input)).toBe(expected);
  });

  it("throws TypeError on empty or invalid URL", () => {
    expect(() => deriveRestBaseUrl("")).toThrow(TypeError);
    expect(() => deriveRestBaseUrl("   ")).toThrow(TypeError);
    expect(() => deriveRestBaseUrl("not-a-url")).toThrow();
  });
});

describe("recordOutcomeByKey — single event", () => {
  it("POSTs to /api/v1/outcomes/by-key using AMUND_API_KEY and AMUND_ENDPOINT", async () => {
    process.env.AMUND_API_KEY = "mhq_test_key"; // pragma: allowlist secret
    process.env.AMUND_ENDPOINT = "https://dev-api.amundai.com/v1/traces";

    const calls: Array<{ url: string; init: RequestInit }> = [];
    globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response(JSON.stringify(fakeResult({ event_id: "evt_42" })), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof globalThis.fetch;

    const occurredAt = new Date("2026-12-07T15:00:00.000Z");
    const stateOccurredAt = new Date("2026-12-07T14:59:00.000Z");
    const watermark = new Date("2026-12-07T15:05:00.000Z");

    const res = await amund.recordOutcomeByKey(
      {
        keyType: "zendesk_ticket",
        keyValue: 4812,
        success: true,
        outcome: "resolved",
        occurredAt,
        eventId: "evt_42",
        state: {
          recordState: "resolved",
          stateOccurredAt,
          sourceEventId: "sevt_42",
          sourceSequence: 7,
          observation: { complete: true, healthy: true, watermark },
        },
      },
      { dryRun: true },
    );

    expect(res).not.toBeNull();
    expect(res!.event_id).toBe("evt_42");
    expect(res!.applied).toBe(1);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://dev-api.amundai.com/api/v1/outcomes/by-key");
    expect(calls[0]!.init.method).toBe("POST");

    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer mhq_test_key");
    expect(headers["Content-Type"]).toBe("application/json");
    expect(headers["User-Agent"]).toMatch(/^amund-typescript\//);

    const body = JSON.parse(String(calls[0]!.init.body));
    expect(body).toEqual({
      key_type: "zendesk_ticket",
      key_value: 4812,
      success: true,
      outcome: "resolved",
      occurred_at: "2026-12-07T15:00:00.000Z",
      event_id: "evt_42",
      source: DEFAULT_OUTCOME_SOURCE,
      dry_run: true,
      state: {
        source: DEFAULT_OUTCOME_SOURCE,
        record_state: "resolved",
        state_occurred_at: "2026-12-07T14:59:00.000Z",
        source_event_id: "sevt_42",
        source_sequence: 7,
        observation: {
          complete: true,
          healthy: true,
          watermark: "2026-12-07T15:05:00.000Z",
        },
      },
    });
  });

  it("supports state-only events without success and preserves custom state.source", async () => {
    amund.init({
      apiKey: "mhq_init_key", // pragma: allowlist secret
      endpoint: "https://api.amundai.com/api/v1/traces/batch",
    });

    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify(fakeResult({ applied: 0, state_only: true })), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof globalThis.fetch;

    const res = await amund.recordOutcomeByKey({
      keyType: "zendesk_ticket",
      keyValue: "9901",
      eventId: "evt_state_only",
      state: {
        source: "billing_worker",
        recordState: "reopened",
        stateOccurredAt: "2026-12-07T15:00:00Z",
        sourceEventId: "bw_1",
      },
    });

    expect(res?.state_only).toBe(true);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).not.toHaveProperty("success");
    expect(bodies[0]!.source).toBe("sdk_by_key");
    expect((bodies[0]!.state as Record<string, unknown>).source).toBe("billing_worker");
  });
});

describe("recordOutcomeByKey — batching (<= 100 per request)", () => {
  it("returns empty results with zero HTTP calls for an empty array", async () => {
    process.env.AMUND_API_KEY = "mhq_test_key"; // pragma: allowlist secret
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as typeof globalThis.fetch;

    const res = await amund.recordOutcomeByKey([]);
    expect(res).toEqual({ results: [] });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("chunks 250 events into 100 + 100 + 50 requests and merges results in order", async () => {
    process.env.AMUND_API_KEY = "mhq_test_key"; // pragma: allowlist secret
    process.env.AMUND_ENDPOINT = "https://api.amundai.com";

    const chunkSizes: number[] = [];
    globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe("https://api.amundai.com/api/v1/outcomes/by-key");
      const parsed = JSON.parse(String(init?.body)) as {
        events: Array<{ event_id: string; source: string }>;
      };
      expect(parsed.events.length).toBeLessThanOrEqual(MAX_OUTCOME_EVENTS_PER_BATCH);
      for (const ev of parsed.events) {
        expect(ev.source).toBe("sdk_by_key");
      }
      chunkSizes.push(parsed.events.length);
      return new Response(
        JSON.stringify({
          results: parsed.events.map((ev) => fakeResult({ event_id: ev.event_id })),
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof globalThis.fetch;

    const events = Array.from({ length: 250 }, (_, i) => ({
      keyType: "order",
      keyValue: `ord-${i}`,
      success: i % 2 === 0,
      eventId: `evt-${i}`,
    }));

    const batchRes = await amund.recordOutcomeByKey(events);
    expect(chunkSizes).toEqual([100, 100, 50]);
    expect(batchRes).not.toBeNull();
    expect(batchRes!.results).toHaveLength(250);
    expect(batchRes!.results[0]!.event_id).toBe("evt-0");
    expect(batchRes!.results[100]!.event_id).toBe("evt-100");
    expect(batchRes!.results[249]!.event_id).toBe("evt-249");
  });
});

describe("recordOutcomeByKey — non-invasive guards", () => {
  it("no-ops and returns null when AMUND_DISABLED=1", async () => {
    process.env.AMUND_API_KEY = "mhq_test_key"; // pragma: allowlist secret
    process.env.AMUND_DISABLED = "1";
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as typeof globalThis.fetch;

    const res = await amund.recordOutcomeByKey({
      keyType: "order",
      keyValue: "1",
      success: true,
    });
    expect(res).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("no-ops and returns null when no API key is configured", async () => {
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as typeof globalThis.fetch;

    const res = await amund.recordOutcomeByKey({
      keyType: "order",
      keyValue: "1",
      success: true,
    });
    expect(res).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("absorbs HTTP errors and returns null without throwing", async () => {
    process.env.AMUND_API_KEY = "mhq_test_key"; // pragma: allowlist secret
    globalThis.fetch = vi.fn(
      async () => new Response("server error", { status: 500 }),
    ) as typeof globalThis.fetch;

    const res = await amund.recordOutcomeByKey({
      keyType: "order",
      keyValue: "1",
      success: true,
    });
    expect(res).toBeNull();
  });

  it("absorbs network errors and returns null without throwing", async () => {
    process.env.AMUND_API_KEY = "mhq_test_key"; // pragma: allowlist secret
    globalThis.fetch = vi.fn(async () => {
      throw new TypeError("fetch failed");
    }) as typeof globalThis.fetch;

    const res = await amund.recordOutcomeByKey({
      keyType: "order",
      keyValue: "1",
      success: true,
    });
    expect(res).toBeNull();
  });
});

describe("recordOutcomeByKey — retries and event_id", () => {
  const okResponse = () =>
    new Response(JSON.stringify(fakeResult()), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });

  function mockFetch(responses: Array<() => Response>) {
    const bodies: Array<Record<string, unknown>> = [];
    let i = 0;
    globalThis.fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      const make = responses[Math.min(i, responses.length - 1)]!;
      i += 1;
      return make();
    }) as typeof globalThis.fetch;
    return bodies;
  }

  const event = { keyType: "order", keyValue: "1", success: true };

  beforeEach(() => {
    process.env.AMUND_API_KEY = "mhq_test_key"; // pragma: allowlist secret
  });

  it("retries a 502 then succeeds, reusing the generated event_id", async () => {
    const bodies = mockFetch([() => new Response("bad gateway", { status: 502 }), okResponse]);
    const res = await amund.recordOutcomeByKey(event);
    expect(res).not.toBeNull();
    expect(bodies).toHaveLength(2);
    expect(typeof bodies[0]!.event_id).toBe("string");
    expect(bodies[0]!.event_id).toBeTruthy();
    expect(bodies[1]!.event_id).toBe(bodies[0]!.event_id);
  });

  it("does not retry a 422", async () => {
    const bodies = mockFetch([() => new Response("unprocessable", { status: 422 })]);
    const res = await amund.recordOutcomeByKey(event);
    expect(res).toBeNull();
    expect(bodies).toHaveLength(1);
  });

  it("retries a 429 and honours Retry-After", async () => {
    const bodies = mockFetch([
      () => new Response("slow down", { status: 429, headers: { "Retry-After": "1" } }),
      okResponse,
    ]);
    const start = Date.now();
    const res = await amund.recordOutcomeByKey(event);
    expect(res).not.toBeNull();
    expect(bodies).toHaveLength(2);
    expect(Date.now() - start).toBeGreaterThanOrEqual(950);
  });

  it("preserves a caller-supplied event_id", async () => {
    const bodies = mockFetch([() => new Response("oops", { status: 503 }), okResponse]);
    await amund.recordOutcomeByKey({ ...event, eventId: "caller-evt-1" });
    expect(bodies.map((b) => b.event_id)).toEqual(["caller-evt-1", "caller-evt-1"]);
  });

  it("resolves null after 3 failed attempts", async () => {
    const bodies = mockFetch([() => new Response("down", { status: 500 })]);
    const res = await amund.recordOutcomeByKey(event);
    expect(res).toBeNull();
    expect(bodies).toHaveLength(3);
    expect(new Set(bodies.map((b) => b.event_id)).size).toBe(1);
  });

  it("generates distinct event_ids per event in a batch and reuses them on retry", async () => {
    const bodies = mockFetch([() => new Response("bad", { status: 502 }), okResponse]);
    await amund.recordOutcomeByKey([event, { ...event, keyValue: "2" }]);
    const first = (bodies[0] as { events: Array<{ event_id: string }> }).events;
    const second = (bodies[1] as { events: Array<{ event_id: string }> }).events;
    expect(first[0]!.event_id).not.toBe(first[1]!.event_id);
    expect(second.map((e) => e.event_id)).toEqual(first.map((e) => e.event_id));
  });
});
